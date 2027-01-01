import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import { OutboundUrlGuard, OutboundUrlRejection } from '../../webhook/outbound/outbound-url-guard';
import {
  FLEET_ENVIRONMENTS_MAX,
  FLEET_ENVIRONMENT_REPOSITORY,
  VERSION_FIELD_DEFAULT,
  type FleetEnvironmentEntry,
  type FleetEnvironmentPatch,
  type IFleetEnvironmentRepository,
} from './domain/fleet-environment.domain';
import {
  FleetEnvironmentDto,
  FleetEnvironmentListDto,
  type CreateFleetEnvironmentDto,
  type UpdateFleetEnvironmentDto,
} from './dto/fleet-environment.dto';
import { FleetEnvironmentException } from './fleet-environment.exception';

/** The refusal sentences of `fleet.json`, under `environment` (400, 404, 409 and 422). */
const I18N_PREFIX = 'fleet.environment';
/** An unknown repository answers the repository texts, not a second copy of the same sentence. */
const REPO_I18N_PREFIX = 'fleet.repos';
/** The audit resource type every write records. */
const RESOURCE_TYPE = 'fleet-environment';

const CREATE_KEY = 'fleet.environment.create';
const UPDATE_KEY = 'fleet.environment.update';
const DELETE_KEY = 'fleet.environment.delete';

/**
 * How many locked reads one patch makes: the first answers the row as it was read, and the second
 * answers the retry a concurrent address change forced. Nothing needs a third.
 */
const UPDATE_ATTEMPTS_MAX = 2;

/**
 * US-004: the environment writes. The repository stays private to `FleetEnvironmentsModule`; this
 * service is what the controller calls.
 *
 * Every write runs in one transaction with its single audit entry. No entry, and no log line, ever
 * holds the address: the summary names the word `created`/`deleted`, or the fields a patch changed.
 */
@Injectable()
export class FleetEnvironmentsService {
  constructor(
    @Inject(FLEET_ENVIRONMENT_REPOSITORY) private readonly repo: IFleetEnvironmentRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly audit: AuditRecorder,
    private readonly urlGuard: OutboundUrlGuard,
  ) {}

  /** `GET /fleet/environments`: every environment of a live project, by repository and then by name. */
  async list(): Promise<FleetEnvironmentListDto> {
    const rows = await this.repo.list();
    return { environments: rows.map((row) => FleetEnvironmentDto.from(row)) };
  }

  /**
   * `POST /fleet/environments`: a new environment with `watchedFrom` now and nothing read yet.
   *
   * Refused with 422 `github app required` unless the repository is a GitHub one with an App
   * installation, with 400 when the address the guard refuses as an outbound destination, with 409
   * when the repository already has the name or `FLEET_ENVIRONMENTS_MAX` environments already exist.
   *
   * The quota lock is taken before the count, in the same transaction as the insert: two concurrent
   * creates at 99 rows would otherwise both read 99 and leave 101. The address check runs before the
   * transaction opens, so no row lock is held across a DNS lookup.
   */
  async create(input: CreateFleetEnvironmentDto, now = new Date()): Promise<FleetEnvironmentDto> {
    const name = input.name.trim();
    const url = input.url.trim();
    const versionField = input.versionField ?? VERSION_FIELD_DEFAULT;
    const repo = await this.repo.findRepo(input.repoId);
    if (repo === null) throw new NotFoundAppException({}, REPO_I18N_PREFIX);
    if (repo.provider !== 'github' || repo.githubInstallationId === null) {
      throw new FleetEnvironmentException('github app required');
    }
    await this.assertAddressAllowed(url);
    try {
      return await this.txManager.run(async () => {
        await this.repo.lockQuota();
        if ((await this.repo.count()) >= FLEET_ENVIRONMENTS_MAX) throw new ConflictAppException({}, I18N_PREFIX);
        const created = await this.repo.create({ repoId: repo.id, name, url, versionField, watchedFrom: now });
        await this.audit.record({
          key: CREATE_KEY, resourceType: RESOURCE_TYPE, resourceId: created.id,
          projectId: repo.projectId, summary: 'created',
        });
        return FleetEnvironmentDto.from(created);
      });
    } catch (error) {
      if (isUniqueViolation(error, 'name')) throw new ConflictAppException({}, I18N_PREFIX);
      throw error;
    }
  }

  /**
   * `PATCH /fleet/environments/:id`: only the fields whose value differs from the stored one are
   * written, and a body that changes nothing writes nothing and records no entry.
   *
   * The address the body names is checked with the outbound guard before the transaction opens, so
   * no row lock is held across the DNS lookup and a refused destination leaves the stored address in
   * place. The patch itself, and the names the audit entry lists, are then computed from the row the
   * transaction locks: two concurrent patches would otherwise each decide from the same stale read,
   * and the one that names the address as it was could silently leave the other's. A change of the
   * address or of the field also moves `watchedFrom` to now and forgets what was read (`version`,
   * `readAt`, `behindSince`), because the version that was read belongs to the address koda no
   * longer calls.
   *
   * One case would need a lookup after the lock: a body whose address repeats the row read before
   * the transaction, while another request changes the stored address in between, so the body's
   * address becomes an effective change this request has not been checked for. That attempt leaves
   * the transaction without writing; the address is then checked here and the locked read is made
   * again with the patch recomputed.
   */
  async update(id: string, body: UpdateFleetEnvironmentDto, now = new Date()): Promise<FleetEnvironmentDto> {
    const candidate = body.url === undefined ? null : body.url.trim();
    /** The addresses this request already asked the guard about: a lookup never runs in a transaction. */
    const checked = new Set<string>();
    /** Set once a locked read found the candidate to be a change it had not been checked for. */
    let mustCheck = false;

    try {
      for (let attempt = 0; attempt < UPDATE_ATTEMPTS_MAX; attempt += 1) {
        const existing = await this.repo.find(id);
        if (existing === null) throw new NotFoundAppException({}, I18N_PREFIX);

        // The candidate address is validated here, before the lock is taken. Only the address as it
        // was read is skipped: a body that repeats the stored one changes nothing about it — unless a
        // locked read already found it to be a change this request must write (`mustCheck`).
        if (candidate !== null && !checked.has(candidate) && (mustCheck || candidate !== existing.url)) {
          await this.assertAddressAllowed(candidate);
          checked.add(candidate);
        }

        const outcome = await this.txManager.run(async () => {
          // Read the row again behind its lock: another patch or the release-watch pass may have
          // written it since the read above, and the patch has to answer that row, not the snapshot.
          const stored = await this.repo.lock(id);
          if (stored === null) throw new NotFoundAppException({}, I18N_PREFIX);
          const { patch, fields } = changesOf(stored, body, now);
          if (fields.length === 0) return { kind: 'done' as const, dto: FleetEnvironmentDto.from(stored) };
          // An address the guard has not answered for cannot be written from inside the transaction:
          // the lookup runs outside it, and the locked read is then made again.
          if (patch.url !== undefined && !checked.has(patch.url)) return { kind: 'retry' as const };
          const updated = await this.repo.update(id, patch);
          if (updated === null) throw new NotFoundAppException({}, I18N_PREFIX);
          await this.audit.record({
            key: UPDATE_KEY, resourceType: RESOURCE_TYPE, resourceId: id,
            projectId: updated.projectId, summary: `fields: ${fields.join(', ')}`,
          });
          return { kind: 'done' as const, dto: FleetEnvironmentDto.from(updated) };
        });
        if (outcome.kind === 'done') return outcome.dto;
        mustCheck = true;
      }
      throw new ConflictAppException({}, I18N_PREFIX);
    } catch (error) {
      if (isUniqueViolation(error, 'name')) throw new ConflictAppException({}, I18N_PREFIX);
      throw error;
    }
  }

  /** `DELETE /fleet/environments/:id`: the row goes with what it has read. */
  async remove(id: string): Promise<void> {
    await this.txManager.run(async () => {
      const existing = await this.repo.find(id);
      if (existing === null) throw new NotFoundAppException({}, I18N_PREFIX);
      if (!(await this.repo.delete(id))) throw new NotFoundAppException({}, I18N_PREFIX);
      await this.audit.record({
        key: DELETE_KEY, resourceType: RESOURCE_TYPE, resourceId: id,
        projectId: existing.projectId, summary: 'deleted',
      });
    });
  }

  /**
   * The address of an environment is an outbound destination koda will call, so it passes the guard
   * the outgoing webhooks pass: a private address, or a plain `http` one without an entry in
   * `WEBHOOK_ALLOWED_HOSTS`, is refused. The refusal names its reason and stores nothing.
   */
  private async assertAddressAllowed(url: string): Promise<void> {
    try {
      await this.urlGuard.checkUrl(url);
    } catch (error) {
      if (error instanceof OutboundUrlRejection) {
        throw new ValidationAppException({ reason: error.reason }, I18N_PREFIX);
      }
      throw error;
    }
  }
}

/**
 * The patch one body asks for: a field only when its value differs from the stored one, plus the
 * names of the fields that changed, sorted so the audit summary is stable.
 *
 * A change of the address or of the field restarts the watch from `now` — `watchedFrom` — and
 * forgets the version that was read, because that version was read from the old address or at the
 * old field.
 */
function changesOf(
  existing: FleetEnvironmentEntry,
  body: UpdateFleetEnvironmentDto,
  now: Date,
): { patch: FleetEnvironmentPatch; fields: string[] } {
  const patch: FleetEnvironmentPatch = {};
  const fields: string[] = [];

  if (body.name !== undefined) {
    const name = body.name.trim();
    if (name !== existing.name) {
      patch.name = name;
      fields.push('name');
    }
  }
  if (body.url !== undefined) {
    const url = body.url.trim();
    if (url !== existing.url) {
      patch.url = url;
      fields.push('url');
    }
  }
  if (body.versionField !== undefined && body.versionField !== existing.versionField) {
    patch.versionField = body.versionField;
    fields.push('versionField');
  }
  if (patch.url !== undefined || patch.versionField !== undefined) {
    patch.watchedFrom = now;
    patch.version = null;
    patch.readAt = null;
    patch.behindSince = null;
  }

  fields.sort();
  return { patch, fields };
}

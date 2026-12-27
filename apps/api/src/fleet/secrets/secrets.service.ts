import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException, type IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import { SECRET_LEVELS, type SecretLevel } from '../../config/secret-stores.config';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { CiSyncTokenRefReader } from '../ci-sync/ci-sync-token-ref.reader';
import { SecretTargetsService } from '../ci-sync/secret-targets.service';
import { SecretDto } from './dto/secret.dto';
import type { SecretLevelBindingDto, SecretStoreHealthDto, SecretStoreStatusDto } from './dto/secret-store-status.dto';
import { isMaskableValue, parseMaskHosts } from './masked-variable';
import { SecretValueCleaner } from './secret-value-cleaner';
import {
  AVAILABLE_DELIVERIES,
  deliveriesAllowedFor,
  jobVariableNameProblem,
  newStoreKey,
  SECRET_REPOSITORY,
  SECRET_VALUE_MAX_LENGTH,
  type ISecretRepository,
  type Secret,
  type SecretDelivery,
  type SecretPatch,
  type SecretValueRef,
} from './secret.domain';
import { SECRET_STORE_REGISTRY, type SecretStoreRegistry } from './store/secret-store-registry';
import type { SecretValueStore } from './store/secret-value-store';
import { StoredValueWriter, type CommitOptions, type ValueLog } from './stored-value.writer';

export interface CreateSecretBody {
  name: string;
  level: SecretLevel;
  value: string;
  deliveries?: SecretDelivery[];
  maskHosts?: string[];
}

export interface CreateProjectSecretBody extends CreateSecretBody {
  repoId?: string | null;
}

export interface UpdateSecretBody {
  value?: string;
  deliveries?: SecretDelivery[];
  maskHosts?: string[];
  disabled?: boolean;
  /** Project routes only: null moves the secret to the project, an id to that repo. */
  repoId?: string | null;
}

type SecretAction = 'created' | 'rotated' | 'updated' | 'deleted';

/** A patch that disables or enables a secret; `only` when it changes nothing else. */
interface Toggle {
  disabled: boolean;
  only: boolean;
}

/** No NUL and no lone surrogate: a store would hold an altered value. */
function isStorable(value: string): boolean {
  return !value.includes('\0') && (value as string & { isWellFormed(): boolean }).isWellFormed();
}

function isMasked(deliveries: readonly SecretDelivery[] | undefined): boolean {
  return deliveries?.includes('MASKED_VARIABLE') === true;
}

/** Undefined when the patch leaves the secret as enabled or disabled as it was. */
function toggleOf(current: Secret, patch: SecretPatch): Toggle | undefined {
  if (patch.disabledAt === undefined) return undefined;
  const disabled = patch.disabledAt !== null;
  if (disabled === (current.disabledAt !== null)) return undefined;
  const only = Object.keys(patch).every((field) => field === 'disabledAt' || field === 'updatedById');
  return { disabled, only };
}

const PERMISSION_VERBS: Readonly<Record<SecretAction, 'create' | 'update' | 'delete'>> = {
  created: 'create',
  rotated: 'update',
  updated: 'update',
  deleted: 'delete',
};

/**
 * Secret management. The order of store and row, and when a value may be removed, is `StoredValueWriter`'s;
 * a value no row points at is removed on a best-effort basis.
 *
 * Methods take `projectId: null` for the GLOBAL routes, which also decides the permission key recorded.
 */
@Injectable()
export class SecretsService {
  private readonly logger = new Logger(SecretsService.name);
  private readonly valueLog: ValueLog = { logger: this.logger, label: 'secret value' };

  constructor(
    @Inject(SECRET_REPOSITORY) private readonly repository: ISecretRepository,
    @Inject(SECRET_STORE_REGISTRY) private readonly registry: SecretStoreRegistry,
    private readonly cleaner: SecretValueCleaner,
    private readonly activity: FleetActivityService,
    private readonly values: StoredValueWriter,
    private readonly audit: AuditRecorder,
    private readonly targets: SecretTargetsService,
    private readonly syncTokens: CiSyncTokenRefReader,
  ) {}

  async createGlobal(actorId: string, body: CreateSecretBody): Promise<SecretDto> {
    return this.create(actorId, null, null, body);
  }

  async createForProject(actorId: string, projectId: string, body: CreateProjectSecretBody): Promise<SecretDto> {
    return this.create(actorId, projectId, body.repoId ?? null, body);
  }

  async updateGlobal(actorId: string, id: string, patch: UpdateSecretBody): Promise<SecretDto> {
    return this.update(actorId, null, id, patch);
  }

  async updateForProject(
    actorId: string,
    projectId: string,
    id: string,
    patch: UpdateSecretBody,
  ): Promise<SecretDto> {
    return this.update(actorId, projectId, id, patch);
  }

  /** `keepForgeCopies` leaves the CI copies on the forges and only forgets them. */
  async removeGlobal(actorId: string, id: string, keepForgeCopies = false): Promise<void> {
    return this.remove(actorId, null, id, keepForgeCopies);
  }

  async removeForProject(actorId: string, projectId: string, id: string, keepForgeCopies = false): Promise<void> {
    return this.remove(actorId, projectId, id, keepForgeCopies);
  }

  async listGlobal(page: IPageOption): Promise<IPageResult<SecretDto>> {
    return this.pageOf(await this.repository.listGlobal(page));
  }

  async listProject(projectId: string, page: IPageOption): Promise<IPageResult<SecretDto>> {
    return this.pageOf(await this.repository.listForProject(projectId, page));
  }

  /** A page with each secret's CI state, read once for all of them. */
  private async pageOf(page: IPageResult<Secret>): Promise<IPageResult<SecretDto>> {
    const counts = await this.targets.counts(page.records);
    return { ...page, records: page.records.map((secret) => SecretDto.from(secret, counts.get(secret.id))) };
  }

  /** The answer to a change that committed: counts that cannot be read must not make it read as failed. */
  private async dtoOf(secret: Secret): Promise<SecretDto> {
    try {
      return SecretDto.from(secret, (await this.targets.counts([secret])).get(secret.id));
    } catch (error) {
      const name = error instanceof Error ? error.name : 'unknown';
      this.logger.warn(`ci target counts could not be read with ${name}: secretId=${secret.id}`);
      return SecretDto.from(secret, null);
    }
  }

  /** The configured stores and level bindings. Ids and states only: nothing says where a store is. */
  async storeStatus(): Promise<SecretStoreStatusDto> {
    const stores = [...this.registry.stores()].sort((a, b) => a.id.localeCompare(b.id));
    const [health, bindings] = await Promise.all([
      Promise.all(stores.map((store) => this.healthOf(store))),
      Promise.all(this.registry.bindings().map((binding) => this.bindingStatus(binding))),
    ]);
    return { stores: health, bindings };
  }

  /** `health()` never throws by contract; a store that breaks it is reported as not reachable. */
  private async healthOf(store: SecretValueStore): Promise<SecretStoreHealthDto> {
    const { id, kind } = store;
    try {
      const { reachable, locked } = await store.health();
      return { id, kind, reachable, locked };
    } catch {
      this.logger.warn(`health check failed for secret store ${id}`);
      return { id, kind, reachable: false, locked: false };
    }
  }

  private async bindingStatus(binding: { level: SecretLevel; storeId: string | null }): Promise<SecretLevelBindingDto> {
    const { level, storeId } = binding;
    if (storeId === null) return { level, storeId, offBoundStore: 0 };
    const [secrets, syncTokens] = await Promise.all([
      this.repository.countOffBoundStore(level, storeId),
      // GitLab sync tokens are held under the standard level's binding.
      level === 'STANDARD' ? this.syncTokens.countOutsideStore(storeId) : 0,
    ]);
    return { level, storeId, offBoundStore: secrets + syncTokens };
  }

  private async create(
    actorId: string,
    projectId: string | null,
    repoId: string | null,
    body: CreateSecretBody,
  ): Promise<SecretDto> {
    const deliveries = body.deliveries ?? [];
    this.assertNewSecret(body, deliveries);
    const requested = this.requestedHosts(body.maskHosts ?? []);
    const maskHosts = this.maskHostsFor(deliveries, requested, [], body.value);
    if (projectId !== null && repoId !== null) await this.assertRepoInProject(projectId, repoId);
    const store = this.values.boundStore(body.level);
    const id = randomUUID();
    const ref: SecretValueRef = { secretId: id, storeId: store.id, storeKey: newStoreKey(body.level, id, 1) };
    await this.values.put(store, ref, body.value, this.valueLog);
    const work = async (): Promise<Secret> => {
      const row = await this.repository.insert({
        id,
        scope: projectId === null ? 'GLOBAL' : repoId === null ? 'PROJECT' : 'REPO',
        projectId,
        repoId,
        name: body.name,
        level: body.level,
        deliveries,
        maskHosts,
        storeId: ref.storeId,
        storeKey: ref.storeKey,
        createdById: actorId,
      });
      await this.record('created', actorId, projectId, row);
      return row;
    };
    const created = await this.commit(work, { written: ref, atRisk: () => [ref] });
    return SecretDto.from(created);
  }

  private async update(
    actorId: string,
    projectId: string | null,
    id: string,
    body: UpdateSecretBody,
  ): Promise<SecretDto> {
    const current = this.assertInScope(await this.repository.findById(id), projectId);
    const changes = await this.changesOf(current, projectId, body);
    const patch: SecretPatch = { ...changes, updatedById: actorId };
    // Refused here before the store is touched, and judged again against the locked row.
    this.withMask(current, patch, body.value);
    const updated = body.value === undefined
      ? await this.applyPatch(actorId, projectId, current, patch)
      : await this.rotate(actorId, projectId, current, patch, body.value);
    return this.dtoOf(updated);
  }

  /** Validates a patch and answers the column changes it asks for, the value aside. */
  private async changesOf(current: Secret, projectId: string | null, body: UpdateSecretBody): Promise<SecretPatch> {
    const { value, deliveries, maskHosts, disabled, repoId } = body;
    if (projectId === null && repoId !== undefined) throw this.validationError('repoId');
    if ([value, deliveries, maskHosts, disabled, repoId].every((field) => field === undefined)) {
      throw this.validationError('patch');
    }
    if (value !== undefined) this.assertValue(value);
    if (deliveries !== undefined) this.assertDeliveries(current.level, current.name, deliveries);
    if (disabled !== undefined && typeof disabled !== 'boolean') throw this.validationError('disabled');
    if (projectId !== null && repoId !== undefined && repoId !== null) {
      await this.assertRepoInProject(projectId, repoId);
    }
    return {
      ...(deliveries !== undefined && { deliveries }),
      ...(maskHosts !== undefined && { maskHosts: this.requestedHosts(maskHosts) }),
      ...(disabled !== undefined && { disabledAt: disabled ? new Date() : null }),
      ...(projectId !== null && repoId !== undefined && {
        scope: repoId === null ? ('PROJECT' as const) : ('REPO' as const),
        projectId,
        repoId,
      }),
    };
  }

  /**
   * A patch that masks the value as it is stored has that value checked first, outside the transaction, and
   * holds only while the row still has the version that was checked.
   */
  private async applyPatch(
    actorId: string,
    projectId: string | null,
    current: Secret,
    patch: SecretPatch,
  ): Promise<Secret> {
    const masks = isMasked(patch.deliveries);
    if (masks && !isMasked(current.deliveries)) await this.assertStoredValueMaskable(current);
    return this.commit(async () => {
      const locked = this.assertInScope(await this.repository.lockById(current.id), projectId);
      if (masks && locked.version !== current.version) throw this.conflict();
      return this.patchAndRecord('updated', actorId, projectId, locked, this.withMask(locked, patch));
    });
  }

  private async assertStoredValueMaskable(current: Secret): Promise<void> {
    const { id: secretId, storeId, storeKey } = current;
    const value = await this.values.read({ secretId, storeId, storeKey }, this.valueLog);
    if (value === null) {
      // A rotation since the row was read removes the old key.
      const latest = await this.repository.findById(secretId);
      if (latest?.version !== current.version) throw this.conflict();
      throw this.values.unavailable('fleet.secrets.storeUnavailable');
    }
    if (!isMaskableValue(value)) throw this.validationError('deliveries');
  }

  /** The new value goes under a new key; the old one is removed only after the row moved on. */
  private async rotate(
    actorId: string,
    projectId: string | null,
    current: Secret,
    patch: SecretPatch,
    value: string,
  ): Promise<Secret> {
    const { id, level } = current;
    const store = this.values.boundStore(level);
    const version = current.version + 1;
    const next: SecretValueRef = { secretId: id, storeId: store.id, storeKey: newStoreKey(level, id, version) };
    await this.values.put(store, next, value, this.valueLog);
    const work = async (): Promise<{ row: Secret; previous: SecretValueRef }> => {
      const locked = this.assertInScope(await this.repository.lockById(id), projectId);
      if (locked.version !== current.version) throw this.conflict();
      return {
        row: await this.patchAndRecord('rotated', actorId, projectId, locked, {
          ...this.withMask(locked, patch, value),
          storeId: next.storeId,
          storeKey: next.storeKey,
          version,
        }),
        previous: { secretId: id, storeId: locked.storeId, storeKey: locked.storeKey },
      };
    };
    const { row, previous } = await this.commit(work, {
      written: next,
      atRisk: (done) => [next, done.previous],
    });
    await this.cleaner.discard([previous]);
    return row;
  }

  private async remove(
    actorId: string,
    projectId: string | null,
    id: string,
    keepForgeCopies: boolean,
  ): Promise<void> {
    const work = async (): Promise<SecretValueRef> => {
      const current = this.assertInScope(await this.repository.lockById(id), projectId);
      // Before the row goes: its targets stop naming it then.
      const kept = keepForgeCopies ? await this.targets.drop(id) : 0;
      if (!keepForgeCopies) await this.targets.markForRemoval(id);
      if (!(await this.repository.remove(id))) throw this.notFound();
      await this.record('deleted', actorId, projectId, current, { copiesKept: kept > 0 });
      return { secretId: id, storeId: current.storeId, storeKey: current.storeKey };
    };
    const removed = await this.commit(work, { atRisk: (ref) => [ref] });
    await this.cleaner.discard([removed]);
  }

  private async patchAndRecord(
    action: SecretAction,
    actorId: string,
    projectId: string | null,
    locked: Secret,
    patch: SecretPatch,
  ): Promise<Secret> {
    await this.assertTargetsAllow(locked, patch);
    const row = await this.repository.patch(locked.id, patch);
    if (!row) throw this.notFound();
    const toggle = toggleOf(locked, patch);
    if (action === 'rotated' || toggle) await this.targets.touch(row.id);
    await this.record(action, actorId, projectId, row, { toggle });
    return row;
  }

  /** A secret's CI targets hold it to its CI delivery, and to a scope that covers each of their repos. */
  private async assertTargetsAllow(locked: Secret, patch: SecretPatch): Promise<void> {
    const { deliveries, scope, projectId = null, repoId = null } = patch;
    const dropsCi = locked.deliveries.includes('CI_SECRET') && deliveries?.includes('CI_SECRET') === false;
    if (dropsCi && (await this.targets.hasTargets(locked.id))) {
      throw new ConflictAppException({}, 'fleet.secrets.hasTargets');
    }
    if (scope && (await this.targets.hasTargetsOutside(locked.id, { scope, projectId, repoId }))) {
      throw new ConflictAppException({}, 'fleet.secrets.targetOutOfScope');
    }
  }

  /** One transaction under the value rules; a taken name is the 409 of this service. */
  private commit<T>(work: () => Promise<T>, values: Pick<CommitOptions<T>, 'written' | 'atRisk'> = {}): Promise<T> {
    return this.values.commit(work, {
      ...values,
      log: this.valueLog,
      translate: (error) => (isUniqueViolation(error, 'scopeKey')
        ? new ConflictAppException({}, 'fleet.secrets.duplicate')
        : error),
    });
  }

  /** The activity and audit entry of one write, inside the caller's transaction. No value reaches either. */
  private async record(
    action: SecretAction,
    actorId: string,
    projectId: string | null,
    row: Secret,
    { toggle, copiesKept = false }: { toggle?: Toggle; copiesKept?: boolean } = {},
  ): Promise<void> {
    const { id, name, level, deliveries, maskHosts, scope } = row;
    await this.activity.record({
      actorType: 'USER', actorId, action: `secret.${action}`, entityType: 'secret', entityId: id,
      projectId: row.projectId,
      payload: {
        name, level, deliveries, scope,
        ...(maskHosts.length > 0 && { maskHosts }),
        ...(toggle && { disabled: toggle.disabled }),
      },
    });
    await this.audit.record({
      key: `${projectId === null ? 'fleet' : 'project'}.secret.${PERMISSION_VERBS[action]}`,
      resourceType: 'secret', resourceId: id, projectId: row.projectId,
      summary: `${toggle?.only ? (toggle.disabled ? 'disabled' : 'enabled') : action} ${name} (${level}, ${scope})`
        + (copiesKept ? ', CI copies kept' : ''),
    });
  }

  /** A GLOBAL route sees GLOBAL rows, a project route its own; anything else is the missing-id 404. */
  private assertInScope(row: Secret | null, projectId: string | null): Secret {
    const visible = row !== null
      && (projectId === null ? row.scope === 'GLOBAL' : row.scope !== 'GLOBAL' && row.projectId === projectId);
    if (!visible) throw this.notFound();
    return row;
  }

  private async assertRepoInProject(projectId: string, repoId: string): Promise<void> {
    if (typeof repoId !== 'string') throw this.validationError('repoId');
    const owner = await this.repository.findRepoProject(repoId);
    if (owner !== projectId) throw new NotFoundAppException({}, 'fleet.repos');
  }

  private assertNewSecret(body: CreateSecretBody, deliveries: SecretDelivery[]): void {
    if (typeof body.name !== 'string' || jobVariableNameProblem(body.name) === 'shape') {
      throw this.validationError('name');
    }
    if (!SECRET_LEVELS.includes(body.level)) throw this.validationError('level');
    this.assertValue(body.value);
    this.assertDeliveries(body.level, body.name, deliveries);
  }

  private assertValue(value: string): void {
    if (typeof value !== 'string' || value.length < 1 || value.length > SECRET_VALUE_MAX_LENGTH || !isStorable(value)) {
      throw this.validationError('value');
    }
  }

  private assertDeliveries(level: SecretLevel, name: string, deliveries: SecretDelivery[]): void {
    const allowed = deliveriesAllowedFor(level).filter((delivery) => AVAILABLE_DELIVERIES.includes(delivery));
    const valid = Array.isArray(deliveries)
      && new Set(deliveries).size === deliveries.length
      && deliveries.every((delivery) => allowed.includes(delivery))
      && !(deliveries.some((delivery) => delivery !== 'CI_SECRET') && jobVariableNameProblem(name) !== null);
    if (!valid) throw this.validationError('deliveries');
  }

  /** The hosts a body asks for, lower-cased; an empty list asks for none. */
  private requestedHosts(hosts: unknown): string[] {
    if (Array.isArray(hosts) && hosts.length === 0) return [];
    const parsed = parseMaskHosts(hosts);
    if (!parsed) throw this.validationError('maskHosts');
    return parsed;
  }

  /**
   * The hosts a row of these deliveries is left with: those asked for, else those it holds. Refuses a masked
   * row without hosts or with a new value that cannot be masked, and hosts on a row that is not masked.
   */
  private maskHostsFor(
    deliveries: readonly SecretDelivery[],
    requested: string[] | undefined,
    held: string[],
    value?: string,
  ): string[] {
    if (!isMasked(deliveries)) {
      if (requested !== undefined && requested.length > 0) throw this.validationError('maskHosts');
      return [];
    }
    const hosts = requested ?? held;
    if (hosts.length === 0) throw this.validationError('maskHosts');
    if (value !== undefined && !isMaskableValue(value)) throw this.validationError('value');
    return hosts;
  }

  /** The patch with the hosts it leaves the row with, named when asked for or changed. */
  private withMask(row: Secret, patch: SecretPatch, value?: string): SecretPatch {
    const hosts = this.maskHostsFor(patch.deliveries ?? row.deliveries, patch.maskHosts, row.maskHosts, value);
    const changed = hosts.join() !== row.maskHosts.join();
    return patch.maskHosts !== undefined || changed ? { ...patch, maskHosts: hosts } : patch;
  }

  private conflict(): ConflictAppException {
    return new ConflictAppException({}, 'fleet.secrets.conflict');
  }

  private validationError(field: string): ValidationAppException {
    return new ValidationAppException({ [field]: 'invalid', property: field }, 'fleet.secrets.validation');
  }

  private notFound(): NotFoundAppException {
    return new NotFoundAppException({}, 'fleet.secrets.notFound');
  }
}

import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import { AUTH_CFG, type IAuthConfig } from '../../config/auth.config';
import { generateHeartbeatToken } from '../common/fleet-keys';
import {
  HEARTBEATS_MAX,
  HEARTBEAT_REPOSITORY,
  type HeartbeatPatch,
  type HeartbeatRecord,
  type IHeartbeatRepository,
} from './domain/heartbeat.domain';
import {
  HeartbeatCreatedDto,
  HeartbeatDto,
  HeartbeatListDto,
  type CreateHeartbeatDto,
  type UpdateHeartbeatDto,
} from './dto/heartbeat.dto';

/** The refusal sentences of `fleet.json`, under `heartbeat` (`404`, `409`). */
const I18N_PREFIX = 'fleet.heartbeat';
/** The audit resource type every write records. */
const RESOURCE_TYPE = 'heartbeat';

const CREATE_KEY = 'fleet.heartbeat.create';
const UPDATE_KEY = 'fleet.heartbeat.update';
const ROTATE_KEY = 'fleet.heartbeat.token.rotate';
const DELETE_KEY = 'fleet.heartbeat.delete';

/**
 * US-003: the heartbeat writes. The repository stays private to `HeartbeatsModule`; this service is
 * what the controller calls, and `HeartbeatReader` is what the other modules read.
 *
 * Every write runs in one transaction with its single audit entry, and no entry ever holds a token:
 * the summary names the fields, the action or the word `created`/`deleted`.
 */
@Injectable()
export class HeartbeatsService {
  constructor(
    @Inject(HEARTBEAT_REPOSITORY) private readonly repo: IHeartbeatRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    @Inject(AUTH_CFG) private readonly authConfig: IAuthConfig,
    private readonly audit: AuditRecorder,
  ) {}

  /** `GET /fleet/heartbeats`: every heartbeat by name, each with its state at `now`. */
  async list(now = new Date()): Promise<HeartbeatListDto> {
    const rows = await this.repo.list();
    return {
      generatedAt: now.toISOString(),
      heartbeats: rows.map((row) => HeartbeatDto.from(row, now)),
    };
  }

  /**
   * `POST /fleet/heartbeats`: a new heartbeat with its first token, `expectedFrom` now. Refused with
   * 409 when the name is taken or `HEARTBEATS_MAX` heartbeats already exist.
   *
   * The quota lock is taken before the count, in the same transaction as the insert: two concurrent
   * creates at 99 rows would otherwise both read 99 and leave 101, and the row past `HEARTBEATS_MAX`
   * is read by nothing (the list, the findings and the alert all stop at the limit).
   */
  async create(input: CreateHeartbeatDto, now = new Date()): Promise<HeartbeatCreatedDto> {
    const { raw, hash } = generateHeartbeatToken(this.authConfig.apiKeySecret ?? '');
    const name = input.name.trim();
    try {
      const row = await this.txManager.run(async () => {
        await this.repo.lockQuota();
        if ((await this.repo.count()) >= HEARTBEATS_MAX) throw new ConflictAppException({}, I18N_PREFIX);
        const created = await this.repo.create({
          name,
          tokenHash: hash,
          intervalSec: input.intervalSec,
          graceSec: input.graceSec,
          expectedFrom: now,
        });
        await this.audit.record({
          key: CREATE_KEY, resourceType: RESOURCE_TYPE, resourceId: created.id, projectId: null, summary: 'created',
        });
        return created;
      });
      return HeartbeatCreatedDto.from(row, raw, now);
    } catch (error) {
      if (isUniqueViolation(error, 'name')) throw new ConflictAppException({}, I18N_PREFIX);
      throw error;
    }
  }

  /**
   * `PATCH /fleet/heartbeats/:id`: only the fields whose value differs from the stored one are
   * written. A change of `intervalSec` or `graceSec` also moves `expectedFrom` to now, so a shorter
   * interval is not late at once; a body that changes nothing writes nothing and records no entry.
   */
  async update(id: string, body: UpdateHeartbeatDto, now = new Date()): Promise<HeartbeatDto> {
    return this.txManager.run(async () => {
      const existing = await this.repo.find(id);
      if (existing === null) throw new NotFoundAppException({}, I18N_PREFIX);

      const { patch, fields } = changesOf(existing, body, now);
      if (fields.length === 0) return HeartbeatDto.from(existing, now);

      try {
        const updated = await this.repo.update(id, patch);
        if (updated === null) throw new NotFoundAppException({}, I18N_PREFIX);
        await this.audit.record({
          key: UPDATE_KEY,
          resourceType: RESOURCE_TYPE,
          resourceId: id,
          projectId: null,
          summary: `fields: ${fields.join(', ')}`,
        });
        return HeartbeatDto.from(updated, now);
      } catch (error) {
        if (isUniqueViolation(error, 'name')) throw new ConflictAppException({}, I18N_PREFIX);
        throw error;
      }
    });
  }

  /** `POST /fleet/heartbeats/:id/token`: a new token that replaces the old one at once. */
  async rotateToken(id: string, now = new Date()): Promise<HeartbeatCreatedDto> {
    const { raw, hash } = generateHeartbeatToken(this.authConfig.apiKeySecret ?? '');
    const row = await this.txManager.run(async () => {
      const updated = await this.repo.update(id, { tokenHash: hash });
      if (updated === null) throw new NotFoundAppException({}, I18N_PREFIX);
      await this.audit.record({
        key: ROTATE_KEY, resourceType: RESOURCE_TYPE, resourceId: id, projectId: null, summary: 'token rotated',
      });
      return updated;
    });
    return HeartbeatCreatedDto.from(row, raw, now);
  }

  /** `DELETE /fleet/heartbeats/:id`: the row goes, and with it its token. */
  async remove(id: string): Promise<void> {
    await this.txManager.run(async () => {
      const deleted = await this.repo.delete(id);
      if (!deleted) throw new NotFoundAppException({}, I18N_PREFIX);
      await this.audit.record({
        key: DELETE_KEY, resourceType: RESOURCE_TYPE, resourceId: id, projectId: null, summary: 'deleted',
      });
    });
  }
}

/**
 * The patch one body asks for: a field only when its value differs from the stored one, plus the
 * names of the fields that changed, sorted so the audit summary is stable.
 *
 * A change of either period restarts the count from `now` — `expectedFrom` — so shortening the
 * interval does not make the heartbeat late the moment it is saved.
 */
function changesOf(
  existing: HeartbeatRecord,
  body: UpdateHeartbeatDto,
  now: Date,
): { patch: HeartbeatPatch; fields: string[] } {
  const patch: HeartbeatPatch = {};
  const fields: string[] = [];

  if (body.name !== undefined) {
    const name = body.name.trim();
    if (name !== existing.name) {
      patch.name = name;
      fields.push('name');
    }
  }
  if (body.intervalSec !== undefined && body.intervalSec !== existing.intervalSec) {
    patch.intervalSec = body.intervalSec;
    fields.push('intervalSec');
  }
  if (body.graceSec !== undefined && body.graceSec !== existing.graceSec) {
    patch.graceSec = body.graceSec;
    fields.push('graceSec');
  }
  if (patch.intervalSec !== undefined || patch.graceSec !== undefined) patch.expectedFrom = now;

  fields.sort();
  return { patch, fields };
}

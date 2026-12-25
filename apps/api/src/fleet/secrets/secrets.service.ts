import { randomUUID } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { AppException, NotFoundAppException, ValidationAppException, type IPageOption } from '@nathapp/nestjs-common';
import { TRANSACTION_MANAGER, type IPageResult, type ITransactionManager } from '@nathapp/nestjs-data';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import { SECRET_LEVELS, type SecretLevel } from '../../config/secret-stores.config';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { SecretDto } from './dto/secret.dto';
import type { SecretLevelBindingDto, SecretStoreHealthDto, SecretStoreStatusDto } from './dto/secret-store-status.dto';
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
import { describeStoreError, type SecretValueStore } from './store/secret-value-store';

export interface CreateSecretBody {
  name: string;
  level: SecretLevel;
  value: string;
  deliveries?: SecretDelivery[];
}

export interface CreateProjectSecretBody extends CreateSecretBody {
  repoId?: string | null;
}

export interface UpdateSecretBody {
  value?: string;
  deliveries?: SecretDelivery[];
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
 * Secret management. The store is written before the row, never inside a transaction, so a row never
 * points at a value that was not stored; a value no row points at is removed on a best-effort basis.
 *
 * Methods take `projectId: null` for the GLOBAL routes, which also decides the permission key recorded.
 */
@Injectable()
export class SecretsService {
  private readonly logger = new Logger(SecretsService.name);

  constructor(
    @Inject(SECRET_REPOSITORY) private readonly repository: ISecretRepository,
    @Inject(SECRET_STORE_REGISTRY) private readonly registry: SecretStoreRegistry,
    private readonly cleaner: SecretValueCleaner,
    private readonly activity: FleetActivityService,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly audit: AuditRecorder,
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

  async removeGlobal(actorId: string, id: string): Promise<void> {
    return this.remove(actorId, null, id);
  }

  async removeForProject(actorId: string, projectId: string, id: string): Promise<void> {
    return this.remove(actorId, projectId, id);
  }

  async listGlobal(page: IPageOption): Promise<IPageResult<SecretDto>> {
    const result = await this.repository.listGlobal(page);
    return { ...result, records: result.records.map(SecretDto.from) };
  }

  async listProject(projectId: string, page: IPageOption): Promise<IPageResult<SecretDto>> {
    const result = await this.repository.listForProject(projectId, page);
    return { ...result, records: result.records.map(SecretDto.from) };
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
    const offBoundStore = storeId === null ? 0 : await this.repository.countOffBoundStore(level, storeId);
    return { level, storeId, offBoundStore };
  }

  private async create(
    actorId: string,
    projectId: string | null,
    repoId: string | null,
    body: CreateSecretBody,
  ): Promise<SecretDto> {
    const deliveries = body.deliveries ?? [];
    this.assertNewSecret(body, deliveries);
    if (projectId !== null && repoId !== null) await this.assertRepoInProject(projectId, repoId);
    const store = this.boundStore(body.level);
    const id = randomUUID();
    const ref: SecretValueRef = { secretId: id, storeId: store.id, storeKey: newStoreKey(body.level, id, 1) };
    await this.putValue(store, ref, body.value);
    const work = async (): Promise<Secret> => {
      const row = await this.repository.insert({
        id,
        scope: projectId === null ? 'GLOBAL' : repoId === null ? 'PROJECT' : 'REPO',
        projectId,
        repoId,
        name: body.name,
        level: body.level,
        deliveries,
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
    const updated = body.value === undefined
      ? await this.applyPatch(actorId, projectId, id, patch)
      : await this.rotate(actorId, projectId, current, patch, body.value);
    return SecretDto.from(updated);
  }

  /** Validates a patch and answers the column changes it asks for, the value aside. */
  private async changesOf(current: Secret, projectId: string | null, body: UpdateSecretBody): Promise<SecretPatch> {
    const { value, deliveries, disabled, repoId } = body;
    if (projectId === null && repoId !== undefined) throw this.validationError('repoId');
    if ([value, deliveries, disabled, repoId].every((field) => field === undefined)) {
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
      ...(disabled !== undefined && { disabledAt: disabled ? new Date() : null }),
      ...(projectId !== null && repoId !== undefined && {
        scope: repoId === null ? ('PROJECT' as const) : ('REPO' as const),
        projectId,
        repoId,
      }),
    };
  }

  private async applyPatch(
    actorId: string,
    projectId: string | null,
    id: string,
    patch: SecretPatch,
  ): Promise<Secret> {
    return this.commit(async () => {
      const locked = this.assertInScope(await this.repository.lockById(id), projectId);
      return this.patchAndRecord('updated', actorId, projectId, locked, patch);
    });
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
    const store = this.boundStore(level);
    const version = current.version + 1;
    const next: SecretValueRef = { secretId: id, storeId: store.id, storeKey: newStoreKey(level, id, version) };
    await this.putValue(store, next, value);
    const work = async (): Promise<{ row: Secret; previous: SecretValueRef }> => {
      const locked = this.assertInScope(await this.repository.lockById(id), projectId);
      if (locked.version !== current.version) throw new ConflictAppException({}, 'fleet.secrets.conflict');
      return {
        row: await this.patchAndRecord('rotated', actorId, projectId, locked, {
          ...patch,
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

  private async remove(actorId: string, projectId: string | null, id: string): Promise<void> {
    const work = async (): Promise<SecretValueRef> => {
      const current = this.assertInScope(await this.repository.lockById(id), projectId);
      if (!(await this.repository.remove(id))) throw this.notFound();
      await this.record('deleted', actorId, projectId, current);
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
    const row = await this.repository.patch(locked.id, patch);
    if (!row) throw this.notFound();
    await this.record(action, actorId, projectId, row, toggleOf(locked, patch));
    return row;
  }

  /**
   * One transaction. When the work itself threw, nothing can have committed and the value written for it is
   * removed. When the work finished and the transaction still failed, the outcome of COMMIT is unknown (a
   * connection dropped while the database was finishing it), so no value is removed: the ones that may now
   * be unreferenced are logged.
   */
  private async commit<T>(
    work: () => Promise<T>,
    values: { written?: SecretValueRef; atRisk?: (result: T) => SecretValueRef[] } = {},
  ): Promise<T> {
    const outcome: { finished?: { result: T } } = {};
    try {
      return await this.txManager.run(async () => {
        const result = await work();
        outcome.finished = { result };
        return result;
      });
    } catch (error) {
      if (outcome.finished) this.warnUnknownOutcome(values.atRisk?.(outcome.finished.result) ?? []);
      else if (values.written) await this.cleaner.discard([values.written]);
      if (isUniqueViolation(error, 'scopeKey')) throw new ConflictAppException({}, 'fleet.secrets.duplicate');
      throw error;
    }
  }

  private warnUnknownOutcome(refs: readonly SecretValueRef[]): void {
    if (refs.length === 0) return;
    const where = refs
      .map(({ secretId, storeId, storeKey }) => `secretId=${secretId} storeId=${storeId} storeKey=${storeKey}`)
      .join(', ');
    this.logger.warn(`secret value may be unreferenced, the outcome of a commit is unknown: ${where}`);
  }

  /** The activity and audit entry of one write, inside the caller's transaction. No value reaches either. */
  private async record(
    action: SecretAction,
    actorId: string,
    projectId: string | null,
    row: Secret,
    toggle?: Toggle,
  ): Promise<void> {
    const { id, name, level, deliveries, scope } = row;
    await this.activity.record({
      actorType: 'USER', actorId, action: `secret.${action}`, entityType: 'secret', entityId: id,
      projectId: row.projectId,
      payload: { name, level, deliveries, scope, ...(toggle && { disabled: toggle.disabled }) },
    });
    await this.audit.record({
      key: `${projectId === null ? 'fleet' : 'project'}.secret.${PERMISSION_VERBS[action]}`,
      resourceType: 'secret', resourceId: id, projectId: row.projectId,
      summary: `${toggle?.only ? (toggle.disabled ? 'disabled' : 'enabled') : action} ${name} (${level}, ${scope})`,
    });
  }

  private boundStore(level: SecretLevel): SecretValueStore {
    const store = this.registry.storeFor(level);
    if (!store) throw this.unavailable('fleet.secrets.levelUnbound');
    return store;
  }

  private async putValue(store: SecretValueStore, ref: SecretValueRef, value: string): Promise<void> {
    try {
      await store.put(ref.storeKey, value);
    } catch (error) {
      this.logger.warn(
        `secret value write failed with ${describeStoreError(error)}: secretId=${ref.secretId} storeId=${ref.storeId}`,
      );
      // A write that failed here (a timeout) may still have been applied by the store.
      await this.cleaner.discard([ref]);
      throw this.unavailable('fleet.secrets.storeUnavailable');
    }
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
      && !(deliveries.includes('JOB_VARIABLE') && jobVariableNameProblem(name) !== null);
    if (!valid) throw this.validationError('deliveries');
  }

  private validationError(field: string): ValidationAppException {
    return new ValidationAppException({ [field]: 'invalid', property: field }, 'fleet.secrets.validation');
  }

  private notFound(): NotFoundAppException {
    return new NotFoundAppException({}, 'fleet.secrets.notFound');
  }

  private unavailable(key: string): AppException {
    return new AppException(HttpStatus.SERVICE_UNAVAILABLE, {}, key, HttpStatus.SERVICE_UNAVAILABLE);
  }
}

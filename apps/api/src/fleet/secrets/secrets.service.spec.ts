import { Logger } from '@nestjs/common';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { Prisma } from '../../generated/prisma/client';
import type { AuditRecorder } from '../../audit/audit-recorder.service';
import type { FleetActivityService } from '../activity/fleet-activity.service';
import { SecretValueCleaner } from './secret-value-cleaner';
import { SecretsService } from './secrets.service';
import type { ISecretRepository, NewSecret, Secret, SecretPatch } from './secret.domain';
import { InMemorySecretValueStore } from './store/test-helpers/in-memory-secret-value-store';
import { StaticSecretStoreRegistry } from './store/test-helpers/static-secret-store-registry';

const SENTINEL = 'SENTINEL-7f3a9c';
const VALUE = 'first-value';

const duplicateError = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target: ['scopeKey', 'name'] },
  });

const scopeKeyOf = (row: { scope: string; projectId?: string | null; repoId?: string | null }): string =>
  row.scope === 'GLOBAL' ? 'global' : row.scope === 'PROJECT' ? `project:${row.projectId}` : `repo:${row.repoId}`;

/** The repository as the service sees it, holding its rows in a map. */
class FakeSecretRepository {
  readonly rows = new Map<string, Secret>();
  readonly repoProjects = new Map([
    ['repo-1', 'project-1'],
    ['repo-2', 'project-2'],
  ]);
  inserts = 0;

  insert = async (data: NewSecret): Promise<Secret> => {
    this.inserts += 1;
    const now = new Date('2026-01-02T03:04:05.000Z');
    const row: Secret = {
      ...data,
      scopeKey: scopeKeyOf(data),
      projectId: data.projectId ?? null,
      repoId: data.repoId ?? null,
      version: 1,
      updatedById: data.createdById,
      disabledAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(row.id, row);
    return row;
  };
  findById = async (id: string): Promise<Secret | null> => this.rows.get(id) ?? null;
  lockById = async (id: string): Promise<Secret | null> => this.rows.get(id) ?? null;
  findRepoProject = async (repoId: string): Promise<string | null> => this.repoProjects.get(repoId) ?? null;
  patch = async (id: string, patch: SecretPatch): Promise<Secret | null> => {
    const current = this.rows.get(id);
    if (!current) return null;
    const merged = { ...current, ...patch };
    const next = { ...merged, scopeKey: scopeKeyOf(merged) };
    this.rows.set(id, next);
    return next;
  };
  remove = async (id: string): Promise<boolean> => this.rows.delete(id);
  countOffBoundStore = async (level: string, boundStoreId: string): Promise<number> =>
    [...this.rows.values()].filter((row) => row.level === level && row.storeId !== boundStoreId).length;
  listGlobal = async () => this.page([...this.rows.values()].filter((row) => row.scope === 'GLOBAL'));
  listForProject = async (projectId: string) =>
    this.page([...this.rows.values()].filter((row) => row.projectId === projectId));
  private page = (records: Secret[]) => ({
    records, total: records.length, current: 1, size: 50, hasNext: false, hasPrev: false,
  });
}

describe('SecretsService', () => {
  let store: InMemorySecretValueStore;
  let other: InMemorySecretValueStore;
  let repository: FakeSecretRepository;
  let activity: { record: ReturnType<typeof vi.fn> };
  let audit: { record: ReturnType<typeof vi.fn> };
  let log: Array<ReturnType<typeof vi.spyOn>>;
  let warn: ReturnType<typeof vi.spyOn>;
  let service: SecretsService;

  /** Puts the rows back when the work throws, as a rolled-back transaction would. */
  const rollingBack = async <T>(fn: () => Promise<T>): Promise<T> => {
    const before = [...repository.rows];
    try {
      return await fn();
    } catch (error) {
      repository.rows.clear();
      before.forEach(([id, row]) => repository.rows.set(id, row));
      throw error;
    }
  };
  let commitLost: boolean;
  const txManager = {
    /** `commitLost`: a connection that drops during COMMIT, so the work is applied and the caller sees an error. */
    run: async <T>(fn: () => Promise<T>) => {
      if (!commitLost) return rollingBack(fn);
      await fn();
      throw new Error('connection lost');
    },
  } as unknown as ITransactionManager;
  const build = (bindings: ConstructorParameters<typeof StaticSecretStoreRegistry>[1]): SecretsService => {
    const registry = new StaticSecretStoreRegistry([store, other], bindings);
    const secrets = repository as unknown as ISecretRepository;
    return new SecretsService(
      secrets,
      registry,
      new SecretValueCleaner(registry, secrets),
      activity as unknown as FleetActivityService,
      txManager,
      audit as unknown as AuditRecorder,
    );
  };
  const create = (overrides: Partial<Parameters<SecretsService['createGlobal']>[1]> = {}) =>
    service.createGlobal('user-1', { name: 'DEPLOY_VALUE', level: 'LOW', value: VALUE, ...overrides });
  const rowOf = (id: string): Secret => {
    const row = repository.rows.get(id);
    if (!row) throw new Error(`no row ${id}`);
    return row;
  };
  const refusal = async (work: Promise<unknown>): Promise<unknown> => {
    try {
      await work;
    } catch (error) {
      return error;
    }
    throw new Error('expected a refusal');
  };
  const validation = (property: string) => ({
    prefix: 'fleet.secrets.validation',
    args: { [property]: 'invalid', property },
  });

  beforeEach(() => {
    commitLost = false;
    store = new InMemorySecretValueStore('bao');
    other = new InMemorySecretValueStore('bao-two');
    repository = new FakeSecretRepository();
    activity = { record: vi.fn().mockResolvedValue(undefined) };
    audit = { record: vi.fn().mockResolvedValue(undefined) };
    log = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((level) =>
      vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
    );
    warn = log[1];
    service = build({ LOW: 'bao', STANDARD: 'bao' });
  });

  afterEach(() => vi.restoreAllMocks());

  describe('create', () => {
    it('writes the value under the row store key, with version 1 and the bound store', async () => {
      const dto = await create();

      const row = rowOf(dto.id);
      expect(row).toMatchObject({ scope: 'GLOBAL', projectId: null, repoId: null, version: 1, storeId: 'bao' });
      expect(await store.get(row.storeKey)).toBe(VALUE);
      expect(row.storeKey).toContain(`low/${dto.id}/1-`);
    });

    it('answers metadata only', async () => {
      const dto = await create({ deliveries: ['JOB_VARIABLE'] });

      expect(dto).toMatchObject({
        name: 'DEPLOY_VALUE', level: 'LOW', deliveries: ['JOB_VARIABLE'], disabled: false,
        createdById: 'user-1', updatedById: 'user-1', createdAt: '2026-01-02T03:04:05.000Z',
      });
      expect(dto).not.toHaveProperty('value');
      expect(dto).not.toHaveProperty('storeKey');
    });

    it('records the activity and audit entry of a global create', async () => {
      const dto = await create();

      expect(activity.record).toHaveBeenCalledExactlyOnceWith({
        actorType: 'USER', actorId: 'user-1', action: 'secret.created', entityType: 'secret', entityId: dto.id,
        projectId: null, payload: { name: 'DEPLOY_VALUE', level: 'LOW', deliveries: [], scope: 'GLOBAL' },
      });
      expect(audit.record).toHaveBeenCalledExactlyOnceWith({
        key: 'fleet.secret.create', resourceType: 'secret', resourceId: dto.id, projectId: null,
        summary: 'created DEPLOY_VALUE (LOW, GLOBAL)',
      });
    });

    it('creates a PROJECT secret, or a REPO secret carrying its project', async () => {
      const project = await service.createForProject('user-1', 'project-1', { name: 'A', level: 'LOW', value: VALUE });
      const repo = await service.createForProject('user-1', 'project-1', {
        name: 'A', level: 'LOW', value: VALUE, repoId: 'repo-1',
      });

      expect(project).toMatchObject({ scope: 'PROJECT', projectId: 'project-1', repoId: null });
      expect(repo).toMatchObject({ scope: 'REPO', projectId: 'project-1', repoId: 'repo-1' });
      expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
        key: 'project.secret.create', projectId: 'project-1', summary: 'created A (LOW, REPO)',
      }));
    });

    it.each(['repo-2', 'missing'])('refuses repo %s of another project with 404 before any write', async (repoId) => {
      await expect(
        service.createForProject('user-1', 'project-1', { name: 'A', level: 'LOW', value: VALUE, repoId }),
      ).rejects.toMatchObject({ prefix: 'fleet.repos' });

      expect(store.keys()).toEqual([]);
      expect(repository.inserts).toBe(0);
    });

    it('answers 503 levelUnbound and leaves the store untouched', async () => {
      service = build({ STANDARD: 'bao' });
      const put = vi.spyOn(store, 'put');

      const error = await refusal(create());

      expect(error).toMatchObject({ prefix: 'fleet.secrets.levelUnbound' });
      expect((error as { getStatus(): number }).getStatus()).toBe(503);
      expect(put).not.toHaveBeenCalled();
      expect(repository.inserts).toBe(0);
    });

    it.each(['locked', 'unreachable', 'denied'] as const)(
      'answers 503 storeUnavailable and inserts nothing when the store is %s',
      async (failure) => {
        store.setFailure(failure);

        const error = await refusal(create());

        expect(error).toMatchObject({ prefix: 'fleet.secrets.storeUnavailable' });
        expect((error as { getStatus(): number }).getStatus()).toBe(503);
        expect(repository.inserts).toBe(0);
        expect(activity.record).not.toHaveBeenCalled();
      },
    );

    it('removes a value the store applied before it failed', async () => {
      const put = store.put.bind(store);
      vi.spyOn(store, 'put').mockImplementation(async (key, value) => {
        await put(key, value);
        throw new Error('timed out');
      });

      await expect(create()).rejects.toMatchObject({ prefix: 'fleet.secrets.storeUnavailable' });

      expect(store.keys()).toEqual([]);
      expect(repository.inserts).toBe(0);
    });

    it.each(['locked', 'unreachable', 'denied'] as const)('logs that the failed write was %s', async (failure) => {
      store.setFailure(failure);

      await refusal(create());

      expect(warn.mock.calls[0]?.[0]).toContain(`SecretStoreUnavailableError (${failure})`);
    });

    it('answers 503 for any other store error and logs its name only', async () => {
      vi.spyOn(store, 'put').mockRejectedValue(new TypeError(`bad ${VALUE}`));

      const error = await refusal(create());

      expect(error).toMatchObject({ prefix: 'fleet.secrets.storeUnavailable' });
      expect(warn).toHaveBeenCalledTimes(1);
      const [message] = warn.mock.calls[0] as [string];
      expect(message).toContain('bao');
      expect(message).toContain('TypeError');
      expect(message).not.toContain(VALUE);
    });

    it('answers 409 for a duplicate name and removes the value it wrote', async () => {
      repository.insert = async () => {
        throw duplicateError();
      };

      const error = await refusal(create());

      expect(error).toMatchObject({ prefix: 'fleet.secrets.duplicate' });
      expect((error as { getStatus(): number }).getStatus()).toBe(409);
      expect(store.keys()).toEqual([]);
    });

    it('removes the value and rethrows when the transaction fails for another reason', async () => {
      activity.record.mockRejectedValue(new Error('database down'));

      await expect(create()).rejects.toThrow('database down');

      expect(store.keys()).toEqual([]);
    });

    it.each([
      ['name', { name: '1BAD' }],
      ['name', { name: 'x'.repeat(129) }],
      ['level', { level: 'TOP' as never }],
      ['value', { value: '' }],
      ['value', { value: 'x'.repeat(16385) }],
      ['value', { value: 'a\0b' }],
      ['value', { value: 'a\ud800b' }],
      ['value', { value: 7 as never }],
      ['deliveries', { level: 'STANDARD' as const, deliveries: ['JOB_VARIABLE' as const] }],
      ['deliveries', { level: 'STANDARD' as const, deliveries: ['CI_SECRET' as const] }],
      ['deliveries', { deliveries: ['JOB_VARIABLE' as const, 'JOB_VARIABLE' as const] }],
      ['deliveries', { name: 'KODA_X', deliveries: ['JOB_VARIABLE' as const] }],
      ['deliveries', { deliveries: 'JOB_VARIABLE' as never }],
    ])('refuses an invalid %s before any write (%#)', async (property, overrides) => {
      await expect(create(overrides)).rejects.toMatchObject(validation(property));

      expect(store.keys()).toEqual([]);
      expect(repository.inserts).toBe(0);
    });

    it('accepts a value of the maximum length and a reserved name without the delivery', async () => {
      await expect(create({ value: 'x'.repeat(16384), name: 'KODA_X' })).resolves.toMatchObject({ name: 'KODA_X' });
    });

    it('refuses adding JOB_VARIABLE to a reserved name later', async () => {
      const dto = await create({ name: 'KODA_X' });

      await expect(service.updateGlobal('user-1', dto.id, { deliveries: ['JOB_VARIABLE'] }))
        .rejects.toMatchObject(validation('deliveries'));
    });

    it('answers 503 levelUnbound for the HIGH level, which nothing can bind', async () => {
      await expect(create({ level: 'HIGH' })).rejects.toMatchObject({ prefix: 'fleet.secrets.levelUnbound' });
    });
  });

  describe('rotate', () => {
    it('writes a new key, bumps the version and removes the old key', async () => {
      const dto = await create();
      const oldKey = rowOf(dto.id).storeKey;

      const rotated = await service.updateGlobal('user-2', dto.id, { value: 'second-value' });

      const row = rowOf(dto.id);
      expect(rotated).toMatchObject({ version: 2, updatedById: 'user-2' });
      expect(row.storeKey).not.toBe(oldKey);
      expect(store.keys()).toEqual([row.storeKey]);
      expect(await store.get(row.storeKey)).toBe('second-value');
      expect(activity.record).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'secret.rotated' }));
      expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
        key: 'fleet.secret.update', summary: 'rotated DEPLOY_VALUE (LOW, GLOBAL)',
      }));
    });

    it('answers 409 conflict when the locked row moved on, keeping the old value', async () => {
      const dto = await create();
      const before = rowOf(dto.id);
      repository.lockById = async () => ({ ...before, version: before.version + 1 });

      const error = await refusal(service.updateGlobal('user-1', dto.id, { value: 'second-value' }));

      expect(error).toMatchObject({ prefix: 'fleet.secrets.conflict' });
      expect((error as { getStatus(): number }).getStatus()).toBe(409);
      expect(store.keys()).toEqual([before.storeKey]);
      expect(await store.get(before.storeKey)).toBe(VALUE);
      expect(rowOf(dto.id)).toEqual(before);
    });

    it('answers 404 and removes the new value when the row was deleted meanwhile', async () => {
      const dto = await create();
      const { storeKey } = rowOf(dto.id);
      repository.lockById = async () => null;

      await expect(service.updateGlobal('user-1', dto.id, { value: 'second-value' }))
        .rejects.toMatchObject({ prefix: 'fleet.secrets.notFound' });

      expect(store.keys()).toEqual([storeKey]);
    });

    it('moves the value to the store the level is bound to now', async () => {
      const dto = await create();
      service = build({ LOW: 'bao-two' });

      await service.updateGlobal('user-1', dto.id, { value: 'second-value' });

      const row = rowOf(dto.id);
      expect(row.storeId).toBe('bao-two');
      expect(await other.get(row.storeKey)).toBe('second-value');
      expect(store.keys()).toEqual([]);
    });

    it('succeeds with one warning when the old store cannot delete', async () => {
      const dto = await create();
      service = build({ LOW: 'bao-two' });
      store.setFailure('unreachable');

      await expect(service.updateGlobal('user-1', dto.id, { value: 'second-value' }))
        .resolves.toMatchObject({ version: 2 });

      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('answers 503 and keeps the old value when the store is locked', async () => {
      const dto = await create();
      const before = rowOf(dto.id);
      store.setFailure('locked');

      await expect(service.updateGlobal('user-1', dto.id, { value: 'second-value' }))
        .rejects.toMatchObject({ prefix: 'fleet.secrets.storeUnavailable' });

      store.setFailure(null);
      expect(rowOf(dto.id)).toEqual(before);
      expect(store.keys()).toEqual([before.storeKey]);
    });

    it('removes a new value the store applied before it failed, keeping the old one', async () => {
      const dto = await create();
      const { storeKey } = rowOf(dto.id);
      const put = store.put.bind(store);
      vi.spyOn(store, 'put').mockImplementation(async (key, value) => {
        await put(key, value);
        throw new Error('timed out');
      });

      await expect(service.updateGlobal('user-1', dto.id, { value: 'second-value' }))
        .rejects.toMatchObject({ prefix: 'fleet.secrets.storeUnavailable' });

      expect(store.keys()).toEqual([storeKey]);
    });

    it('records one rotation for a patch that also changes other fields', async () => {
      const dto = await create();
      activity.record.mockClear();

      const rotated = await service.updateGlobal('user-1', dto.id, {
        value: 'second-value', disabled: true, deliveries: ['JOB_VARIABLE'],
      });

      expect(rotated).toMatchObject({ version: 2, disabled: true, deliveries: ['JOB_VARIABLE'] });
      expect(activity.record.mock.calls.map(([entry]) => entry.action)).toEqual(['secret.rotated']);
    });
  });

  describe('a transaction whose outcome is unknown', () => {
    const unknown = (...refs: Array<[string, string, string]>): string =>
      'secret value may be unreferenced, the outcome of a commit is unknown: ' +
      refs.map(([id, storeId, storeKey]) => `secretId=${id} storeId=${storeId} storeKey=${storeKey}`).join(', ');

    it('discards the new value when the work of a create throws', async () => {
      activity.record.mockRejectedValue(new Error('database down'));

      await expect(create()).rejects.toThrow('database down');

      expect(store.keys()).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    });

    it('keeps the value of a create whose work finished, with one warning naming its key', async () => {
      commitLost = true;

      await expect(create()).rejects.toThrow('connection lost');

      const [row] = [...repository.rows.values()];
      expect(store.keys()).toEqual([row?.storeKey]);
      expect(warn.mock.calls).toEqual([[unknown([row?.id as string, 'bao', row?.storeKey as string])]]);
    });

    it('keeps the value even when the row does not show the commit yet', async () => {
      commitLost = true;
      repository.findById = async () => null;

      await expect(create()).rejects.toThrow('connection lost');

      expect(store.keys()).toHaveLength(1);
    });

    it('discards only the new key when the work of a rotation throws', async () => {
      const dto = await create();
      const { storeKey } = rowOf(dto.id);
      activity.record.mockRejectedValue(new Error('database down'));

      await expect(service.updateGlobal('user-1', dto.id, { value: 'second-value' }))
        .rejects.toThrow('database down');

      expect(store.keys()).toEqual([storeKey]);
      expect(warn).not.toHaveBeenCalled();
    });

    it('keeps both values of a rotation whose work finished, with one warning naming both keys', async () => {
      const dto = await create();
      const previous = rowOf(dto.id).storeKey;
      service = build({ LOW: 'bao-two' });
      commitLost = true;

      await expect(service.updateGlobal('user-1', dto.id, { value: 'second-value' }))
        .rejects.toThrow('connection lost');

      const next = rowOf(dto.id).storeKey;
      expect(store.keys()).toEqual([previous]);
      expect(other.keys()).toEqual([next]);
      expect(warn.mock.calls).toEqual([[unknown([dto.id, 'bao-two', next], [dto.id, 'bao', previous])]]);
    });

    it('keeps the value of a delete whose work finished, with one warning naming its key', async () => {
      const dto = await create();
      const { storeKey } = rowOf(dto.id);
      commitLost = true;

      await expect(service.removeGlobal('user-1', dto.id)).rejects.toThrow('connection lost');

      expect(store.keys()).toEqual([storeKey]);
      expect(warn.mock.calls).toEqual([[unknown([dto.id, 'bao', storeKey])]]);
    });

    it('logs nothing for a patch without a value, which strands nothing', async () => {
      const dto = await create();
      commitLost = true;

      await expect(service.updateGlobal('user-1', dto.id, { disabled: true })).rejects.toThrow('connection lost');

      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('other patches', () => {
    it('disables and enables without calling the store', async () => {
      const dto = await create();
      const put = vi.spyOn(store, 'put');

      expect(await service.updateGlobal('user-1', dto.id, { disabled: true })).toMatchObject({ disabled: true });
      expect(rowOf(dto.id).disabledAt).toBeInstanceOf(Date);
      expect(await service.updateGlobal('user-1', dto.id, { disabled: false })).toMatchObject({ disabled: false });
      expect(rowOf(dto.id).disabledAt).toBeNull();
      expect(put).not.toHaveBeenCalled();
      expect(activity.record).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'secret.updated' }));
      expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'fleet.secret.update' }));
    });

    it('tells a disable and an enable apart in the activity payload and the audit summary', async () => {
      const dto = await create();
      const payload = { name: 'DEPLOY_VALUE', level: 'LOW', deliveries: [], scope: 'GLOBAL' };

      await service.updateGlobal('user-1', dto.id, { disabled: true });
      expect(activity.record).toHaveBeenLastCalledWith(expect.objectContaining({
        payload: { ...payload, disabled: true },
      }));
      expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
        summary: 'disabled DEPLOY_VALUE (LOW, GLOBAL)',
      }));

      await service.updateGlobal('user-1', dto.id, { disabled: false });
      expect(activity.record).toHaveBeenLastCalledWith(expect.objectContaining({
        payload: { ...payload, disabled: false },
      }));
      expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
        summary: 'enabled DEPLOY_VALUE (LOW, GLOBAL)',
      }));
    });

    it('keeps the plain summary and payload for a patch that leaves the state as it was', async () => {
      const dto = await create();

      await service.updateGlobal('user-1', dto.id, { disabled: false });

      expect(activity.record.mock.lastCall?.[0].payload).not.toHaveProperty('disabled');
      expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
        summary: 'updated DEPLOY_VALUE (LOW, GLOBAL)',
      }));
    });

    it('records a disable beside other changes as an update or a rotation', async () => {
      const dto = await create();

      await service.updateGlobal('user-1', dto.id, { disabled: true, deliveries: ['JOB_VARIABLE'] });
      expect(activity.record.mock.lastCall?.[0].payload).toMatchObject({ disabled: true });
      expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
        summary: 'updated DEPLOY_VALUE (LOW, GLOBAL)',
      }));

      await service.updateGlobal('user-1', dto.id, { disabled: false, value: 'second-value' });
      expect(activity.record.mock.lastCall?.[0].payload).toMatchObject({ disabled: false });
      expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
        summary: 'rotated DEPLOY_VALUE (LOW, GLOBAL)',
      }));
    });

    it('rotates a disabled secret and leaves it disabled', async () => {
      const dto = await create();
      await service.updateGlobal('user-1', dto.id, { disabled: true });

      await expect(service.updateGlobal('user-1', dto.id, { value: 'second-value' }))
        .resolves.toMatchObject({ disabled: true, version: 2 });
    });

    it.each([
      ['patch', {}],
      ['repoId', { repoId: null }],
      ['repoId', { repoId: 'repo-1', disabled: true }],
      ['disabled', { disabled: 'yes' as never }],
      ['value', { value: null as never }],
      ['deliveries', { deliveries: null as never }],
    ])('refuses an invalid %s of a global patch (%#)', async (property, patch) => {
      const dto = await create();

      await expect(service.updateGlobal('user-1', dto.id, patch)).rejects.toMatchObject(validation(property));
    });

    it('moves a secret between the project and its repos', async () => {
      const dto = await service.createForProject('user-1', 'project-1', { name: 'A', level: 'LOW', value: VALUE });

      expect(await service.updateForProject('user-1', 'project-1', dto.id, { repoId: 'repo-1' }))
        .toMatchObject({ scope: 'REPO', repoId: 'repo-1', projectId: 'project-1' });
      expect(await service.updateForProject('user-1', 'project-1', dto.id, { repoId: null }))
        .toMatchObject({ scope: 'PROJECT', repoId: null, projectId: 'project-1' });
      expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
        key: 'project.secret.update', projectId: 'project-1',
      }));
    });

    it('refuses a move to another project repo with 404', async () => {
      const dto = await service.createForProject('user-1', 'project-1', { name: 'A', level: 'LOW', value: VALUE });

      await expect(service.updateForProject('user-1', 'project-1', dto.id, { repoId: 'repo-2' }))
        .rejects.toMatchObject({ prefix: 'fleet.repos' });
      expect(rowOf(dto.id).scope).toBe('PROJECT');
    });

    it.each([7, {}, true])('refuses a repoId of %j as invalid, on create and on update', async (repoId) => {
      const dto = await service.createForProject('user-1', 'project-1', { name: 'A', level: 'LOW', value: VALUE });
      const lookup = vi.spyOn(repository, 'findRepoProject');

      await expect(service.updateForProject('user-1', 'project-1', dto.id, { repoId: repoId as never }))
        .rejects.toMatchObject(validation('repoId'));
      await expect(service.createForProject('user-1', 'project-1', {
        name: 'B', level: 'LOW', value: VALUE, repoId: repoId as never,
      })).rejects.toMatchObject(validation('repoId'));
      expect(lookup).not.toHaveBeenCalled();
    });

    it('answers 409 duplicate when the name is taken at the target scope', async () => {
      const dto = await service.createForProject('user-1', 'project-1', { name: 'A', level: 'LOW', value: VALUE });
      repository.patch = async () => {
        throw duplicateError();
      };

      await expect(service.updateForProject('user-1', 'project-1', dto.id, { repoId: 'repo-1' }))
        .rejects.toMatchObject({ prefix: 'fleet.secrets.duplicate' });
    });
  });

  describe('scoping', () => {
    it('answers the same 404 for a missing id, a GLOBAL id and another project id on project routes', async () => {
      const global = await create();
      const foreign = await service.createForProject('user-1', 'project-2', { name: 'B', level: 'LOW', value: VALUE });
      const notFound = { prefix: 'fleet.secrets.notFound' };

      for (const id of ['missing', global.id, foreign.id]) {
        await expect(service.updateForProject('user-1', 'project-1', id, { disabled: true }))
          .rejects.toMatchObject(notFound);
        await expect(service.updateForProject('user-1', 'project-1', id, { value: 'second-value' }))
          .rejects.toMatchObject(notFound);
        await expect(service.removeForProject('user-1', 'project-1', id)).rejects.toMatchObject(notFound);
      }
      expect(rowOf(global.id).disabledAt).toBeNull();
      expect(store.keys()).toHaveLength(2);
    });

    it('answers 404 for a project secret on the global methods', async () => {
      const dto = await service.createForProject('user-1', 'project-1', { name: 'A', level: 'LOW', value: VALUE });

      await expect(service.updateGlobal('user-1', dto.id, { disabled: true }))
        .rejects.toMatchObject({ prefix: 'fleet.secrets.notFound' });
      await expect(service.removeGlobal('user-1', dto.id))
        .rejects.toMatchObject({ prefix: 'fleet.secrets.notFound' });
    });

    it('lists a page of metadata per scope', async () => {
      await create();
      await service.createForProject('user-1', 'project-1', { name: 'A', level: 'LOW', value: VALUE });

      const global = await service.listGlobal({ current: 1, size: 50 });
      const project = await service.listProject('project-1', { current: 1, size: 50 });

      expect(global).toMatchObject({ total: 1, records: [{ name: 'DEPLOY_VALUE' }] });
      expect(project).toMatchObject({ total: 1, records: [{ name: 'A' }] });
      expect(global.records[0]).not.toHaveProperty('storeKey');
    });
  });

  describe('remove', () => {
    it('removes the row, then the value from the recorded store', async () => {
      const dto = await create();
      service = build({ LOW: 'bao-two' });

      await service.removeGlobal('user-2', dto.id);

      expect(repository.rows.size).toBe(0);
      expect(store.keys()).toEqual([]);
      expect(activity.record).toHaveBeenLastCalledWith(expect.objectContaining({
        action: 'secret.deleted', actorId: 'user-2', entityId: dto.id,
      }));
      expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
        key: 'fleet.secret.delete', summary: 'deleted DEPLOY_VALUE (LOW, GLOBAL)',
      }));
    });

    it('keeps the value when the transaction fails', async () => {
      const dto = await create();
      activity.record.mockRejectedValue(new Error('database down'));

      await expect(service.removeGlobal('user-1', dto.id)).rejects.toThrow('database down');

      expect(store.keys()).toHaveLength(1);
    });

    it('records the project key on the project route', async () => {
      const dto = await service.createForProject('user-1', 'project-1', { name: 'A', level: 'LOW', value: VALUE });

      await service.removeForProject('user-1', 'project-1', dto.id);

      expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
        key: 'project.secret.delete', projectId: 'project-1',
      }));
    });
  });

  describe('store status', () => {
    const healthy = { kind: 'memory', reachable: true, locked: false };

    it('lists the stores by id and the bindings of all three levels, in order', async () => {
      const registry = new StaticSecretStoreRegistry([other, store], { STANDARD: 'bao-two', LOW: 'bao' });
      service = new SecretsService(
        repository as unknown as ISecretRepository,
        registry,
        new SecretValueCleaner(registry, repository as unknown as ISecretRepository),
        activity as unknown as FleetActivityService,
        txManager,
        audit as unknown as AuditRecorder,
      );

      await expect(service.storeStatus()).resolves.toEqual({
        stores: [{ id: 'bao', ...healthy }, { id: 'bao-two', ...healthy }],
        bindings: [
          { level: 'LOW', storeId: 'bao', offBoundStore: 0 },
          { level: 'STANDARD', storeId: 'bao-two', offBoundStore: 0 },
          { level: 'HIGH', storeId: null, offBoundStore: 0 },
        ],
      });
    });

    it('does not count an unbound level', async () => {
      const count = vi.spyOn(repository, 'countOffBoundStore');

      await service.storeStatus();

      expect(count.mock.calls).toEqual([['LOW', 'bao'], ['STANDARD', 'bao']]);
    });

    it('reports a locked store and still resolves', async () => {
      store.setFailure('locked');

      const status = await service.storeStatus();

      expect(status.stores).toEqual([
        { id: 'bao', kind: 'memory', reachable: true, locked: true },
        { id: 'bao-two', ...healthy },
      ]);
    });

    it('reports a store whose health call rejects as not reachable', async () => {
      vi.spyOn(store, 'health').mockRejectedValue(new Error('boom'));

      const status = await service.storeStatus();

      expect(status.stores[0]).toEqual({ id: 'bao', kind: 'memory', reachable: false, locked: false });
      expect(warn.mock.calls).toEqual([['health check failed for secret store bao']]);
    });

    it('counts the rows of a level left on a previous store', async () => {
      await create();
      await create({ name: 'SECOND' });
      await create({ name: 'THIRD', level: 'STANDARD' });
      service = build({ LOW: 'bao-two', STANDARD: 'bao' });

      const status = await service.storeStatus();

      expect(status.bindings.map(({ offBoundStore }) => offBoundStore)).toEqual([2, 0, 0]);
    });
  });

  describe('what leaves the service', () => {
    it('never carries the value, and every activity payload has the allowed fields only', async () => {
      const returned: unknown[] = [];
      const thrown: unknown[] = [];

      const dto = await create({ value: SENTINEL });
      returned.push(dto);
      returned.push(await service.updateGlobal('user-1', dto.id, { value: `${SENTINEL}-2` }));
      returned.push(await service.updateGlobal('user-1', dto.id, { disabled: true }));
      store.setFailure('locked');
      thrown.push(await refusal(service.updateGlobal('user-1', dto.id, { value: SENTINEL })));
      thrown.push(await refusal(create({ name: 'B', value: SENTINEL })));
      store.setFailure(null);
      vi.spyOn(store, 'put').mockRejectedValueOnce(new Error(`echo ${SENTINEL}`));
      thrown.push(await refusal(create({ name: 'C', value: SENTINEL })));
      thrown.push(await refusal(create({ name: '1', value: SENTINEL })));
      thrown.push(await refusal(create({ name: 'D', value: `${SENTINEL}\0` })));
      store.setFailure(null);
      vi.spyOn(store, 'delete').mockRejectedValue(new Error(`echo ${SENTINEL}`));
      await service.removeGlobal('user-1', dto.id);
      commitLost = true;
      thrown.push(await refusal(create({ name: 'E', value: SENTINEL })));
      const [kept] = [...repository.rows.values()];
      thrown.push(await refusal(service.updateGlobal('user-1', kept?.id as string, { value: SENTINEL })));
      thrown.push(await refusal(service.removeGlobal('user-1', kept?.id as string)));

      const spoken = JSON.stringify([
        returned,
        thrown.map((error) => [(error as Error).message, error]),
        activity.record.mock.calls,
        audit.record.mock.calls,
        log.flatMap((spy) => spy.mock.calls),
      ]);
      expect(thrown).toHaveLength(8);
      expect(warn).toHaveBeenCalled();
      expect(spoken).not.toContain(SENTINEL);
      expect(activity.record.mock.calls.length).toBeGreaterThanOrEqual(4);
      for (const [entry] of activity.record.mock.calls) {
        const toggled = 'disabled' in entry.payload ? ['disabled'] : [];
        expect(Object.keys(entry.payload).sort()).toEqual(['deliveries', ...toggled, 'level', 'name', 'scope'].sort());
      }
    });
  });
});

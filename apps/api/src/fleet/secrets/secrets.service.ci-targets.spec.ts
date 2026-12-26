import { Logger } from '@nestjs/common';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import type { AuditRecorder } from '../../audit/audit-recorder.service';
import type { FleetActivityService } from '../activity/fleet-activity.service';
import type { CiSyncTokenRefReader } from '../ci-sync/ci-sync-token-ref.reader';
import type { SecretTargetsService } from '../ci-sync/secret-targets.service';
import { SecretValueCleaner } from './secret-value-cleaner';
import type { ISecretRepository, Secret } from './secret.domain';
import { SecretsService } from './secrets.service';
import { InMemorySecretValueStore } from './store/test-helpers/in-memory-secret-value-store';
import { StaticSecretStoreRegistry } from './store/test-helpers/static-secret-store-registry';
import { StoredValueWriter } from './stored-value.writer';
import { FakeSecretRepository } from './test-helpers/fake-secret-repository';

const VALUE = 'first-value';

describe('SecretsService and CI targets', () => {
  let store: InMemorySecretValueStore;
  let repository: FakeSecretRepository;
  let audit: { record: ReturnType<typeof vi.fn> };
  let targets: {
    hasTargets: ReturnType<typeof vi.fn>;
    hasTargetsOutside: ReturnType<typeof vi.fn>;
    touch: ReturnType<typeof vi.fn>;
    markForRemoval: ReturnType<typeof vi.fn>;
    drop: ReturnType<typeof vi.fn>;
    counts: ReturnType<typeof vi.fn>;
  };
  let service: SecretsService;

  /** Puts the rows back when the work throws, as a rolled-back transaction would. */
  const txManager = {
    run: async <T>(fn: () => Promise<T>) => {
      const before = [...repository.rows];
      try {
        return await fn();
      } catch (error) {
        repository.rows.clear();
        before.forEach(([id, row]) => repository.rows.set(id, row));
        throw error;
      }
    },
  } as unknown as ITransactionManager;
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

  beforeEach(() => {
    store = new InMemorySecretValueStore('bao');
    repository = new FakeSecretRepository();
    audit = { record: vi.fn().mockResolvedValue(undefined) };
    targets = {
      hasTargets: vi.fn().mockResolvedValue(false),
      hasTargetsOutside: vi.fn().mockResolvedValue(false),
      touch: vi.fn().mockResolvedValue(undefined),
      markForRemoval: vi.fn().mockResolvedValue(undefined),
      drop: vi.fn().mockResolvedValue(0),
      counts: vi.fn().mockResolvedValue(new Map()),
    };
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const registry = new StaticSecretStoreRegistry([store], { LOW: 'bao', STANDARD: 'bao' });
    const secrets = repository as unknown as ISecretRepository;
    const cleaner = new SecretValueCleaner(registry, secrets);
    service = new SecretsService(
      secrets,
      registry,
      cleaner,
      { record: vi.fn().mockResolvedValue(undefined) } as unknown as FleetActivityService,
      new StoredValueWriter(registry, cleaner, txManager),
      audit as unknown as AuditRecorder,
      targets as unknown as SecretTargetsService,
      { countOutsideStore: vi.fn().mockResolvedValue(0) } as unknown as CiSyncTokenRefReader,
    );
  });

  afterEach(() => vi.restoreAllMocks());

  const delivered = () => create({ level: 'STANDARD', deliveries: ['CI_SECRET'] });
  const inProject = (repoId: string | null = null) => service.createForProject('user-1', 'project-1', {
    name: 'DEPLOY_VALUE', level: 'STANDARD', value: VALUE, deliveries: ['CI_SECRET'], repoId,
  });

  it('answers the CI state of each secret, read once for a whole page', async () => {
    const dto = await delivered();
    const state = { synced: 1, pending: 0, failed: 2, off: 0, removing: 0 };
    targets.counts.mockResolvedValue(new Map([[dto.id, state]]));
    targets.counts.mockClear();

    const page = await service.listGlobal({ current: 1, size: 20 });
    const updated = await service.updateGlobal('user-1', dto.id, { disabled: true });

    expect(dto.ciTargets).toEqual({ synced: 0, pending: 0, failed: 0, off: 0, removing: 0 });
    expect(page.records[0].ciTargets).toEqual(state);
    expect(updated.ciTargets).toEqual(state);
    expect(targets.counts).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a disable', { disabled: true }],
    ['a rotation', { value: 'second-value' }],
  ])('answers %s that committed without counts when they cannot be read', async (_case, patch) => {
    const dto = await delivered();
    targets.counts.mockRejectedValueOnce(new TypeError('database gone'));
    const warned = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const updated = await service.updateGlobal('user-1', dto.id, patch);

    expect(updated.ciTargets).toBeNull();
    expect(updated.id).toBe(dto.id);
    expect(rowOf(dto.id).updatedById).toBe('user-1');
    expect(warned.mock.calls).toEqual([[expect.stringContaining('TypeError')]]);
    expect(JSON.stringify(warned.mock.calls)).not.toContain('database gone');
  });

  it('brings the targets up to date on a rotation, a disable and an enable', async () => {
    const dto = await delivered();

    for (const patch of [{ value: 'second-value' }, { disabled: true }, { disabled: false }]) {
      targets.touch.mockClear();
      await service.updateGlobal('user-1', dto.id, patch);
      expect(targets.touch).toHaveBeenCalledExactlyOnceWith(dto.id);
    }
  });

  it('leaves the targets alone for a patch that changes nothing they hold', async () => {
    const dto = await delivered();

    await service.updateGlobal('user-1', dto.id, { disabled: false });
    await service.updateGlobal('user-1', dto.id, { deliveries: ['CI_SECRET'] });

    expect(targets.touch).not.toHaveBeenCalled();
    expect(targets.hasTargets).not.toHaveBeenCalled();
    expect(targets.hasTargetsOutside).not.toHaveBeenCalled();
  });

  it('touches the targets once for a patch that rotates and disables', async () => {
    const dto = await delivered();

    await service.updateGlobal('user-1', dto.id, { value: 'second-value', disabled: true });

    expect(targets.touch).toHaveBeenCalledExactlyOnceWith(dto.id);
  });

  it.each([
    ['alone', {}],
    ['beside a rotation', { value: 'second-value' }],
  ])('refuses to remove the CI delivery %s while targets exist', async (_case, extra) => {
    const dto = await delivered();
    const before = rowOf(dto.id);
    targets.hasTargets.mockResolvedValue(true);

    const error = await refusal(service.updateGlobal('user-1', dto.id, { ...extra, deliveries: [] }));

    expect(error).toMatchObject({ prefix: 'fleet.secrets.hasTargets' });
    expect((error as { getStatus(): number }).getStatus()).toBe(409);
    expect(rowOf(dto.id)).toEqual(before);
    expect(store.keys()).toEqual([before.storeKey]);
    expect(targets.touch).not.toHaveBeenCalled();
  });

  it('removes the CI delivery of a secret without targets', async () => {
    const dto = await delivered();

    await expect(service.updateGlobal('user-1', dto.id, { deliveries: [] }))
      .resolves.toMatchObject({ deliveries: [] });
    expect(targets.hasTargets).toHaveBeenCalledExactlyOnceWith(dto.id);
  });

  it('refuses a move that leaves a target outside the new scope', async () => {
    const dto = await inProject();
    targets.hasTargetsOutside.mockResolvedValue(true);

    const error = await refusal(
      service.updateForProject('user-1', 'project-1', dto.id, { repoId: 'repo-1' }),
    );

    expect(error).toMatchObject({ prefix: 'fleet.secrets.targetOutOfScope' });
    expect((error as { getStatus(): number }).getStatus()).toBe(409);
    expect(rowOf(dto.id)).toMatchObject({ scope: 'PROJECT', repoId: null });
    expect(targets.hasTargetsOutside).toHaveBeenCalledExactlyOnceWith(
      dto.id, { scope: 'REPO', projectId: 'project-1', repoId: 'repo-1' },
    );
  });

  it('moves a secret whose targets the new scope covers, without queueing anything', async () => {
    const dto = await inProject('repo-1');

    await expect(service.updateForProject('user-1', 'project-1', dto.id, { repoId: null }))
      .resolves.toMatchObject({ scope: 'PROJECT' });
    expect(targets.hasTargetsOutside).toHaveBeenCalledExactlyOnceWith(
      dto.id, { scope: 'PROJECT', projectId: 'project-1', repoId: null },
    );
    expect(targets.touch).not.toHaveBeenCalled();
  });

  it.each([
    ['by default', undefined],
    ['when asked to', false],
  ])('marks the targets for removal before the row goes, %s', async (_case, keepForgeCopies) => {
    const dto = await delivered();
    let rowWasThere = false;
    targets.markForRemoval.mockImplementation(async () => { rowWasThere = repository.rows.has(dto.id); });

    await service.removeGlobal('user-1', dto.id, keepForgeCopies);

    expect(targets.markForRemoval).toHaveBeenCalledExactlyOnceWith(dto.id);
    expect(rowWasThere).toBe(true);
    expect(targets.drop).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
      summary: 'deleted DEPLOY_VALUE (STANDARD, GLOBAL)',
    }));
  });

  it('drops the target rows and says the copies were kept', async () => {
    const dto = await inProject();
    targets.drop.mockResolvedValue(2);

    await service.removeForProject('user-1', 'project-1', dto.id, true);

    expect(targets.drop).toHaveBeenCalledExactlyOnceWith(dto.id);
    expect(targets.markForRemoval).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
      summary: 'deleted DEPLOY_VALUE (STANDARD, PROJECT), CI copies kept',
    }));
  });

  it('says nothing about copies when a secret had no target', async () => {
    const dto = await delivered();

    await service.removeGlobal('user-1', dto.id, true);

    expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
      summary: 'deleted DEPLOY_VALUE (STANDARD, GLOBAL)',
    }));
  });
});

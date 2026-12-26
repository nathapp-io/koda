/**
 * secret-store-core: the secrets service against the real repository, transactions, activity and audit
 * writers, with in-memory stores. The row lock and the version check are what these cases are about.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/secrets/secrets.service.integration.spec.ts
 */
import type { NathApplication } from '@nathapp/nestjs-app';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { AuditRecorder } from '../../../../src/audit/audit-recorder.service';
import { FleetActivityService } from '../../../../src/fleet/activity/fleet-activity.service';
import { CiSyncTokenRefReader } from '../../../../src/fleet/ci-sync/ci-sync-token-ref.reader';
import { SecretTargetsService } from '../../../../src/fleet/ci-sync/secret-targets.service';
import { SecretValueCleaner } from '../../../../src/fleet/secrets/secret-value-cleaner';
import { SECRET_REPOSITORY, type ISecretRepository } from '../../../../src/fleet/secrets/secret.domain';
import { SecretsService } from '../../../../src/fleet/secrets/secrets.service';
import { StoredValueWriter } from '../../../../src/fleet/secrets/stored-value.writer';
import { InMemorySecretValueStore } from '../../../../src/fleet/secrets/store/test-helpers/in-memory-secret-value-store';
import { StaticSecretStoreRegistry } from '../../../../src/fleet/secrets/store/test-helpers/static-secret-store-registry';
import { asTestActor, fixtureDb } from '../../../helpers/action-context';
import { bootHttpApp } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeDb = canRunDbTests() ? describe : describe.skip;

/** Holds every `put` until two have arrived, so both rotations have read the same row version. */
class PairedPutStore extends InMemorySecretValueStore {
  private waiting: Array<() => void> | null = null;

  pairNextPuts(): void {
    this.waiting = [];
  }

  override async put(key: string, value: string): Promise<void> {
    await super.put(key, value);
    const waiting = this.waiting;
    if (!waiting) return;
    await new Promise<void>((resolve) => {
      waiting.push(resolve);
      if (waiting.length < 2) return;
      this.waiting = null;
      waiting.forEach((release) => release());
    });
  }
}

describeDb('secrets service (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let store: PairedPutStore;
  let service: SecretsService;

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
  }, 90_000);

  afterAll(async () => { await app?.close(); });

  beforeEach(async () => {
    await db.secret.deleteMany();
    await db.fleetActivity.deleteMany();
    await db.auditEntry.deleteMany();
    store = new PairedPutStore('bao');
    const registry = new StaticSecretStoreRegistry([store], { LOW: 'bao', STANDARD: 'bao' });
    const repository = app.get<ISecretRepository>(SECRET_REPOSITORY);
    const cleaner = new SecretValueCleaner(registry, repository);
    const direct = new SecretsService(
      repository,
      registry,
      cleaner,
      app.get(FleetActivityService),
      new StoredValueWriter(registry, cleaner, app.get<ITransactionManager>(TRANSACTION_MANAGER)),
      app.get(AuditRecorder),
      app.get(SecretTargetsService, { strict: false }),
      app.get(CiSyncTokenRefReader, { strict: false }),
    );
    // Writes need the context a request would give them.
    service = asTestActor(direct, { type: 'USER', id: 'user-1' });
  });

  afterEach(() => vi.restoreAllMocks());

  const create = (name: string) => service.createGlobal('user-1', { name, level: 'LOW', value: 'first-value' });

  it('commits the row, its activity entry and its audit entry', async () => {
    const created = await create('DEPLOY_VALUE');

    expect(await db.secret.count({ where: { id: created.id, version: 1 } })).toBe(1);
    expect(await db.fleetActivity.findMany({ where: { entityId: created.id } }))
      .toMatchObject([{ action: 'secret.created', entityType: 'secret' }]);
    expect(await db.auditEntry.findMany({ where: { resourceId: created.id } }))
      .toMatchObject([{ key: 'fleet.secret.create' }]);
  });

  it('lets exactly one of two rotations started together win', async () => {
    for (let round = 0; round < 10; round += 1) {
      const { id } = await create(`RACE_${round}`);
      const values = [`left-${round}`, `right-${round}`];
      store.pairNextPuts();

      const results = await Promise.allSettled(
        values.map((value) => service.updateGlobal('user-1', id, { value })),
      );

      const winners = results.flatMap((result, index) => (result.status === 'fulfilled' ? [index] : []));
      const losers = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
      expect(winners).toHaveLength(1);
      expect(losers).toMatchObject([{ prefix: 'fleet.secrets.conflict' }]);
      const row = await db.secret.findUniqueOrThrow({ where: { id } });
      expect(row.version).toBe(2);
      expect(store.keys().filter((key) => key.includes(id))).toEqual([row.storeKey]);
      expect(await store.get(row.storeKey)).toBe(values[winners[0]]);
    }
    expect(store.keys()).toHaveLength(10);
  }, 60_000);

  it('leaves no row and no value when the activity write of a create fails', async () => {
    vi.spyOn(app.get(FleetActivityService), 'record').mockRejectedValueOnce(new Error('activity unavailable'));

    await expect(create('DEPLOY_VALUE')).rejects.toThrow('activity unavailable');

    expect(await db.secret.count()).toBe(0);
    expect(store.keys()).toEqual([]);
  });

  it('answers 409 for a duplicate name and keeps only the first value', async () => {
    const first = await create('DEPLOY_VALUE');

    await expect(create('DEPLOY_VALUE')).rejects.toMatchObject({ prefix: 'fleet.secrets.duplicate' });

    const row = await db.secret.findUniqueOrThrow({ where: { id: first.id } });
    expect(await db.secret.count()).toBe(1);
    expect(store.keys()).toEqual([row.storeKey]);
  });

  describe('CI targets', () => {
    let projectId: string;
    let otherRepoId: string;
    let repoId: string;

    beforeAll(async () => {
      const project = await db.project.create({ data: { name: 'CI Targets', slug: 'ci-targets', key: 'CIT' } });
      projectId = project.id;
      const repo = (name: string) => db.fleetRepo.create({
        data: {
          projectId, provider: 'github', owner: 'acme', name, defaultBranch: 'main', createdById: 'user-1',
        },
      });
      repoId = (await repo('ci-app')).id;
      otherRepoId = (await repo('ci-tools')).id;
    });

    beforeEach(async () => {
      await db.secretCiTarget.deleteMany();
      await db.outboxEvent.deleteMany();
    });

    const target = (secretId: string, name: string, over: { repoId?: string; removing?: boolean } = {}) =>
      db.secretCiTarget.create({
        data: {
          secretId, repoId, kind: 'GITHUB_REPO', name, nameLookup: name, createdById: 'user-1', ...over,
        },
      });
    /** A secret delivered to CI with a target in each repo and one already being removed. */
    const withTargets = async (name: string) => {
      const secret = await service.createForProject('user-1', projectId, {
        name, level: 'STANDARD', value: 'first-value', deliveries: ['CI_SECRET'],
      });
      const first = await target(secret.id, `${name}_A`);
      const second = await target(secret.id, `${name}_B`, { repoId: otherRepoId });
      const leaving = await target(secret.id, `${name}_C`, { removing: true });
      return { id: secret.id, first: first.id, second: second.id, leaving: leaving.id };
    };
    const rows = async () => Object.fromEntries((await db.secretCiTarget.findMany()).map((row) => [row.id, row]));
    const queued = async () => (await db.outboxEvent.findMany({ where: { type: 'secret_ci_sync' } }))
      .map((event) => event.eventId).sort();
    const update = (id: string, patch: Parameters<SecretsService['updateForProject']>[3]) =>
      service.updateForProject('user-1', projectId, id, patch);

    it.each([
      ['a rotation', { value: 'second-value' }],
      ['a disable', { disabled: true }],
    ])('raises the revision and queues each live target on %s', async (_case, patch) => {
      const secret = await withTargets('ROTATE');

      await update(secret.id, patch);

      const after = await rows();
      expect([after[secret.first].revision, after[secret.second].revision, after[secret.leaving].revision])
        .toEqual([2, 2, 1]);
      expect(await queued()).toEqual([secret.first, secret.second].sort());

      // The same state again is no change for the copies.
      if ('disabled' in patch) {
        await update(secret.id, patch);
        expect((await rows())[secret.first].revision).toBe(2);
        expect(await queued()).toHaveLength(2);
      }
    });

    it('raises and queues again on an enable', async () => {
      const secret = await withTargets('ENABLE');

      await update(secret.id, { disabled: true });
      await update(secret.id, { disabled: false });

      expect((await rows())[secret.first].revision).toBe(3);
      expect(await queued()).toHaveLength(4);
    });

    it.each([
      ['a rotation', { value: 'second-value' }],
      ['a disable', { disabled: true }],
    ])('queues nothing and raises nothing when %s rolls back', async (_case, patch) => {
      const secret = await withTargets('ROLLED_BACK');
      vi.spyOn(app.get(FleetActivityService), 'record').mockRejectedValueOnce(new Error('activity unavailable'));

      await expect(update(secret.id, patch)).rejects.toThrow('activity unavailable');

      expect((await rows())[secret.first].revision).toBe(1);
      expect(await queued()).toEqual([]);
    });

    it("queues each target of a GLOBAL secret under its own repo's project", async () => {
      const elsewhere = await db.project.create({ data: { name: 'CI Elsewhere', slug: 'ci-elsewhere', key: 'CIE' } });
      const foreignRepo = await db.fleetRepo.create({
        data: {
          projectId: elsewhere.id, provider: 'github', owner: 'acme', name: 'ci-elsewhere', defaultBranch: 'main',
          createdById: 'user-1',
        },
      });
      const secret = await service.createGlobal('user-1', {
        name: 'EVERYWHERE', level: 'STANDARD', value: 'first-value', deliveries: ['CI_SECRET'],
      });
      const here = await target(secret.id, 'EVERYWHERE_A');
      const there = await target(secret.id, 'EVERYWHERE_B', { repoId: foreignRepo.id });

      await service.updateGlobal('user-1', secret.id, { value: 'second-value' });

      const events = await db.outboxEvent.findMany({ where: { type: 'secret_ci_sync' } });
      expect(events).toHaveLength(2);
      expect(Object.fromEntries(events.map((event) => [event.eventId, event.projectId])))
        .toEqual({ [here.id]: projectId, [there.id]: elsewhere.id });
    });

    it('marks the live targets for removal, and they outlive the secret', async () => {
      const secret = await withTargets('REMOVE');

      await service.removeForProject('user-1', projectId, secret.id);

      const after = await rows();
      for (const id of [secret.first, secret.second]) {
        expect(after[id]).toMatchObject({ secretId: null, removing: true, revision: 2 });
      }
      expect(after[secret.leaving]).toMatchObject({ secretId: null, removing: true, revision: 1 });
      expect(await queued()).toEqual([secret.first, secret.second].sort());
    });

    it('drops the live targets when the copies are kept, and lets a started removal finish', async () => {
      const secret = await withTargets('KEEP');

      await service.removeForProject('user-1', projectId, secret.id, true);

      expect(Object.keys(await rows())).toEqual([secret.leaving]);
      expect(await queued()).toEqual([]);
      expect(await db.auditEntry.findFirst({ where: { resourceId: secret.id, key: 'project.secret.delete' } }))
        .toMatchObject({ summary: 'deleted KEEP (STANDARD, PROJECT), CI copies kept' });
    });

    it.each([false, true])('leaves the secret and its targets when a delete rolls back (keep %s)', async (keep) => {
      const secret = await withTargets(`KEPT_BY_ROLLBACK_${String(keep).toUpperCase()}`);
      const before = await rows();
      vi.spyOn(app.get(FleetActivityService), 'record').mockRejectedValueOnce(new Error('activity unavailable'));

      await expect(service.removeForProject('user-1', projectId, secret.id, keep))
        .rejects.toThrow('activity unavailable');

      expect(await db.secret.count({ where: { id: secret.id } })).toBe(1);
      expect(await rows()).toEqual(before);
      expect(await queued()).toEqual([]);
    });

    it('refuses to remove the CI delivery or to narrow past a target, and changes nothing', async () => {
      const secret = await withTargets('REFUSED');
      const before = await rows();

      await expect(update(secret.id, { deliveries: [] }))
        .rejects.toMatchObject({ prefix: 'fleet.secrets.hasTargets' });
      await expect(update(secret.id, { repoId }))
        .rejects.toMatchObject({ prefix: 'fleet.secrets.targetOutOfScope' });

      expect(await db.secret.findUniqueOrThrow({ where: { id: secret.id } }))
        .toMatchObject({ scope: 'PROJECT', deliveries: ['CI_SECRET'] });
      expect(await rows()).toEqual(before);
      expect(await queued()).toEqual([]);
    });

    it('ignores targets being removed, and moves a secret whose targets stay inside', async () => {
      const secret = await service.createForProject('user-1', projectId, {
        name: 'MOVED', level: 'STANDARD', value: 'first-value', deliveries: ['CI_SECRET'],
      });
      const live = await target(secret.id, 'MOVED_A');
      await target(secret.id, 'MOVED_B', { repoId: otherRepoId, removing: true });

      await update(secret.id, { repoId });
      await update(secret.id, { repoId: null });
      await db.secretCiTarget.update({ where: { id: live.id }, data: { removing: true } });
      await update(secret.id, { deliveries: [] });

      expect((await rows())[live.id].revision).toBe(1);
      expect(await queued()).toEqual([]);
    });
  });
});

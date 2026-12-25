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
import { SecretValueCleaner } from '../../../../src/fleet/secrets/secret-value-cleaner';
import { SECRET_REPOSITORY, type ISecretRepository } from '../../../../src/fleet/secrets/secret.domain';
import { SecretsService } from '../../../../src/fleet/secrets/secrets.service';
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
    const registry = new StaticSecretStoreRegistry([store], { LOW: 'bao' });
    const repository = app.get<ISecretRepository>(SECRET_REPOSITORY);
    const direct = new SecretsService(
      repository,
      registry,
      new SecretValueCleaner(registry, repository),
      app.get(FleetActivityService),
      app.get<ITransactionManager>(TRANSACTION_MANAGER),
      app.get(AuditRecorder),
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
});

/**
 * secret-store-core: deleting a fleet repo cascades its REPO-scoped secret rows away, so their values
 * are removed from the store as well. The store is the real adapter against an in-process OpenBao.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/secrets/repo-delete-secret-values.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { Prisma } from '../../../../src/generated/prisma/client';
import { FLEET_REPO_REPOSITORY, type IFleetRepoRepository } from '../../../../src/fleet/repos/domain/fleet-repo.domain';
import { FleetReposService } from '../../../../src/fleet/repos/fleet-repos.service';
import { AfterCommitService } from '../../../../src/permissions/after-commit.service';
import { SecretsService } from '../../../../src/fleet/secrets/secrets.service';
import type { FakeOpenBao } from '../../../../src/fleet/secrets/store/test-helpers/fake-openbao';
import { asTestActor, fixtureDb, withTestActor } from '../../../helpers/action-context';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { resetDb } from '../../../helpers/reset-db';
import { bootSecretStoreApp, type SecretStoreApp } from '../../../helpers/secret-store-fixture';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeDb = canRunDbTests() ? describe : describe.skip;

describeDb('repo delete and secret values (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let bao: FakeOpenBao;
  let stores: SecretStoreApp;

  const remove = (repoId: string) =>
    request(app.getHttpServer())
      .delete(`/api/fleet/repos/${repoId}`)
      .set({ Authorization: `Bearer ${world.tokens.root}` });
  const createRepo = (name: string) =>
    db.fleetRepo.create({
      data: {
        projectId: world.projectId, provider: 'github', owner: 'acme', name, defaultBranch: 'main',
        githubInstallationId: BigInt(77), createdById: world.ids.root,
      },
    });
  /** The service as the request of `root` would call it. */
  const secrets = () => asTestActor(app.get(SecretsService), { type: 'USER', id: world.ids.root });
  const createSecret = (repoId: string, name: string) =>
    secrets().createForProject(world.ids.root, world.projectId, { name, level: 'LOW', value: 'repo-value', repoId });

  beforeAll(async () => {
    await resetDb();
    stores = await bootSecretStoreApp();
    ({ app, fake: bao } = stores);
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), db);
  }, 90_000);

  afterAll(async () => { await stores?.close(); });

  it('removes the rows and the values of a deleted repo, and leaves other secrets alone', async () => {
    const repo = await createRepo('delete-me');
    const scoped = await createSecret(repo.id, 'REPO_VALUE');
    await secrets().createForProject(world.ids.root, world.projectId, {
      name: 'PROJECT_VALUE', level: 'LOW', value: 'project-value',
    });
    expect(bao.keys('everyday')).toHaveLength(2);

    await remove(repo.id).expect(204);

    expect(await db.secret.findUnique({ where: { id: scoped.id } })).toBeNull();
    const left = await db.secret.findMany();
    expect(left.map((row) => row.name)).toEqual(['PROJECT_VALUE']);
    expect(bao.keys('everyday')).toEqual([left[0]?.storeKey]);
  });

  /** A delete inside a transaction its caller owns, as the approval execution runs an approved one. */
  const removeInOwnedTransaction = (repoId: string, beforeCommit: () => void) =>
    withTestActor({ type: 'USER', id: world.ids.root }, () =>
      app.get(AfterCommitService).scope(() =>
        app.get<ITransactionManager>(TRANSACTION_MANAGER).run(async () => {
          await app.get(FleetReposService).remove(world.ids.root, repoId);
          beforeCommit();
        }),
      ),
    );

  it('keeps the value when the transaction that owns the delete rolls back', async () => {
    const repo = await createRepo('rolled-back');
    const scoped = await createSecret(repo.id, 'ROLLBACK_VALUE');
    const row = await db.secret.findUniqueOrThrow({ where: { id: scoped.id } });

    await expect(
      removeInOwnedTransaction(repo.id, () => { throw new Error('a later step failed'); }),
    ).rejects.toThrow('a later step failed');

    expect(await db.fleetRepo.count({ where: { id: repo.id } })).toBe(1);
    expect(await db.secret.count({ where: { id: scoped.id } })).toBe(1);
    expect(bao.valueOf('everyday', row.storeKey)).toBe('repo-value');
  });

  it('removes the value only once the transaction that owns the delete committed', async () => {
    const repo = await createRepo('committed');
    const scoped = await createSecret(repo.id, 'COMMIT_VALUE');
    const row = await db.secret.findUniqueOrThrow({ where: { id: scoped.id } });
    let beforeCommit: string | undefined;

    await removeInOwnedTransaction(repo.id, () => { beforeCommit = bao.valueOf('everyday', row.storeKey); });

    expect(beforeCommit).toBe('repo-value');
    expect(await db.secret.count({ where: { id: scoped.id } })).toBe(0);
    expect(bao.valueOf('everyday', row.storeKey)).toBeUndefined();
  });

  /** True once another session waits for a row lock on the secret table. */
  const awaitsSecretLock = async (): Promise<boolean> => {
    const [{ waiting }] = await db.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%"Secret"%FOR UPDATE%'`;
    return waiting > 0;
  };

  it('leaves no value behind when a secret is rotated while its repo is being deleted', async () => {
    const repo = await createRepo('rotated-meanwhile');
    const scoped = await createSecret(repo.id, 'RACED_VALUE');
    const before = bao.keys('everyday');
    const repos = app.get<IFleetRepoRepository>(FLEET_REPO_REPOSITORY);
    const deleteRow = repos.delete.bind(repos);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    const spy = vi.spyOn(repos, 'delete').mockImplementation(async (id) => {
      held = true;
      await gate;
      await deleteRow(id);
    });
    try {
      const deletion = remove(repo.id).expect(204).then(() => undefined);
      await vi.waitFor(() => expect(held).toBe(true));

      let settled = false;
      const rotation = secrets()
        .updateForProject(world.ids.root, world.projectId, scoped.id, { value: 'rotated-value' })
        .then(() => 'rotated', (error: { prefix?: string }) => error.prefix)
        .finally(() => { settled = true; });
      // The rotation has written its new value and either waits for the delete or is already through.
      await vi.waitFor(async () => expect(settled || (await awaitsSecretLock())).toBe(true), { timeout: 5_000 });
      release();

      await deletion;
      expect(await rotation).toBe('fleet.secrets.notFound');
    } finally {
      release();
      spy.mockRestore();
    }

    expect(await db.secret.count({ where: { id: scoped.id } })).toBe(0);
    expect(bao.keys('everyday')).toEqual(before.filter((key) => !key.includes(scoped.id)));
  });

  it('keeps the value when the delete is refused because the repo is busy', async () => {
    const repo = await createRepo('busy');
    const scoped = await createSecret(repo.id, 'BUSY_VALUE');
    await db.fleetJob.create({
      data: {
        projectId: world.projectId, repoId: repo.id, ref: 'main', command: 'RUN', feature: 'secret-repo-busy',
        profiles: [], maxCostUsd: new Prisma.Decimal(5), selectorLabels: [], requestedById: world.ids.root,
        state: 'QUEUED',
      },
    });
    const row = await db.secret.findUniqueOrThrow({ where: { id: scoped.id } });

    await remove(repo.id).expect(409);

    expect(await db.secret.count({ where: { id: scoped.id } })).toBe(1);
    expect(bao.valueOf('everyday', row.storeKey)).toBe('repo-value');
  });
});

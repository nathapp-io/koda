/**
 * Who is told about CI copies, on real Postgres: the notification of a new target and the failed syncs on the
 * fleet dashboard. No forge is called; a failure is written onto the target row as the reconciler leaves it.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/ci-sync/ci-target-notices.integration.spec.ts
 */
import request from 'supertest';
import { Logger } from '@nestjs/common';
import type { NathApplication } from '@nathapp/nestjs-app';
import { CiSyncFailureReader } from '../../../../src/fleet/ci-sync/ci-sync-failure.reader';
import { PrismaCiTargetRepository } from '../../../../src/fleet/ci-sync/prisma-ci-target.repository';
import { isReported } from '../../../../src/fleet/dashboard/attention-ci-targets';
import { grantRole } from '../../../../src/permissions/test-helpers/permission-fixtures';
import { FanOutPublisher } from '../../../../src/outbox/fan-out-publisher';
import { fixtureDb } from '../../../helpers/action-context';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { data, resetThrottle, TEST_PASSWORD } from '../../../helpers/http-app';
import { outboxRecord } from '../../../helpers/outbox-record';
import { resetDb } from '../../../helpers/reset-db';
import { bootSecretStoreApp, type SecretStoreApp } from '../../../helpers/secret-store-fixture';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeDb = canRunDbTests() ? describe : describe.skip;

const VALUE = 'sentinel-notice-value-0123456789';
const PROJECT = '/api/projects/web/secrets';
const GLOBAL = '/api/fleet/secrets';
const LONG_AGO = new Date('2026-01-01T00:00:00.000Z');

interface Item {
  kind: string;
  subjectType: string;
  subjectId: string;
  subjectName: string;
  projectSlug: string | null;
  since: string | null;
  failure: string;
  failedTargets: number;
  repos: string[];
}

describeDb('CI target notifications and dashboard attention (PG)', () => {
  let app: NathApplication;
  let stores: SecretStoreApp;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let sequence = 0;

  const call = async (method: 'get' | 'post' | 'delete', url: string, body?: object) => {
    resetThrottle(app);
    const pending = request(app.getHttpServer())[method](url).set({ Authorization: `Bearer ${world.tokens.root}` });
    return body ? pending.send(body) : pending;
  };
  const createSecret = async (base = PROJECT) => {
    sequence += 1;
    const response = await call('post', base, {
      name: `NOTICE_VALUE_${sequence}`, level: 'STANDARD', value: VALUE, deliveries: ['CI_SECRET'],
      password: TEST_PASSWORD,
    });
    expect(response.status).toBe(201);
    return data<{ id: string; name: string }>(response);
  };
  const add = async (secretId: string, base = PROJECT, over: Record<string, unknown> = {}) => {
    const response = await call('post', `${base}/${secretId}/targets`, {
      repoId: world.repoId, kind: 'GITHUB_REPO', password: TEST_PASSWORD, ...over,
    });
    expect(response.status).toBe(201);
    return data<{ id: string }>(response);
  };
  const removeTarget = async (secretId: string, targetId: string) => {
    const response = await call('delete', `${PROJECT}/${secretId}/targets/${targetId}`, { password: TEST_PASSWORD });
    expect(response.status).toBe(200);
  };
  const deleteSecret = async (secretId: string, base = PROJECT, over: Record<string, unknown> = {}) => {
    const response = await call('delete', `${base}/${secretId}`, { password: TEST_PASSWORD, ...over });
    expect(response.status).toBe(200);
  };
  const fail = (id: string, failure = 'permission_missing', failingSince = LONG_AGO) =>
    db.secretCiTarget.update({
      where: { id }, data: { lastError: failure, lastErrorAt: new Date(), failingSince },
    });
  const attention = async (url: string): Promise<Item[]> => {
    const response = await call('get', url);
    expect(response.status).toBe(200);
    return data<{ attention: Item[] }>(response).attention.filter((item) => item.kind === 'ci_sync_failed');
  };
  const inProject = () => attention('/api/projects/web/fleet/dashboard');
  const everywhere = () => attention('/api/fleet/dashboard');

  beforeAll(async () => {
    await resetDb();
    stores = await bootSecretStoreApp();
    app = stores.app;
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), db);
    await grantRole(db, { type: 'USER', id: world.ids.viewer }, 'admin', null);
  }, 90_000);

  beforeEach(async () => {
    stores.fake.setMode('ok');
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    await db.secretCiTarget.deleteMany();
    await db.outboxEvent.deleteMany();
    await db.notification.deleteMany();
  });

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    await stores?.close();
  });

  describe('a new target', () => {
    const events = () => db.outboxEvent.findMany({ where: { type: 'fleet_ci_target_added' }, orderBy: { createdAt: 'asc' } });
    const deliver = async () => {
      for (const row of await events()) {
        await app.get(FanOutPublisher).publish(outboxRecord(row.type, JSON.parse(row.payload), {
          id: row.id, metadata: { projectId: row.projectId, eventId: row.eventId },
        }));
      }
    };
    const notes = async (userId: string) =>
      db.notification.findMany({ where: { userId, kind: 'ci_target_added' }, orderBy: { createdAt: 'asc' } });

    it('tells every admin once, the one who added it included, and again after a remove and a new add', async () => {
      const secret = await createSecret();
      const first = await add(secret.id);
      expect(await events()).toHaveLength(1);
      expect((await events())[0]?.payload).not.toContain(VALUE);

      await deliver();
      await deliver();

      for (const admin of [world.ids.root, world.ids.viewer]) {
        expect(await notes(admin)).toEqual([expect.objectContaining({
          category: 'FLEET_HEALTH', projectId: null, link: '/web/settings?tab=secrets',
          title: `CI secret ${secret.name} is now copied to acme/app`,
        })]);
      }
      expect(await notes(world.ids.dev)).toEqual([]);

      // The row is still being removed, so it is taken over: the same id, a later revision.
      await removeTarget(secret.id, first.id);
      const second = await add(secret.id);
      expect(second.id).toBe(first.id);
      await deliver();

      expect(await notes(world.ids.root)).toHaveLength(2);
      expect(await notes(world.ids.viewer)).toHaveLength(2);
    });

    it('records no event for an add that is refused', async () => {
      const secret = await createSecret();
      await add(secret.id);
      await db.outboxEvent.deleteMany();

      const refused = await call('post', `${PROJECT}/${secret.id}/targets`, {
        repoId: world.repoId, kind: 'GITHUB_REPO', password: TEST_PASSWORD,
      });

      expect(refused.status).toBe(409);
      expect(await events()).toEqual([]);
    });
  });

  describe('failed syncs on the dashboard', () => {
    it('shows one item per secret, and a temporary failure only once it has lasted', async () => {
      const secret = await createSecret();
      const a = await add(secret.id);
      const b = await add(secret.id, PROJECT, { name: 'SECOND_COPY' });
      await fail(a.id, 'provider_error', new Date());
      expect(await inProject()).toEqual([]);

      await fail(a.id, 'provider_error', new Date(Date.now() - 16 * 60_000));
      await fail(b.id);

      const expected = [expect.objectContaining({
        subjectType: 'secret', subjectId: secret.id, subjectName: secret.name, projectSlug: 'web',
        since: LONG_AGO.toISOString(), failure: 'permission_missing', failedTargets: 2, repos: ['acme/app'],
      })];
      expect(await inProject()).toEqual(expected);
      expect(await everywhere()).toEqual(expected);
    });

    it('never shows a project a global secret, not even as the copy it left behind', async () => {
      const global = await createSecret(GLOBAL);
      const target = await add(global.id, GLOBAL);
      const removedBefore = await add(global.id, GLOBAL, { name: 'EARLIER_COPY' });
      await db.secretCiTarget.update({ where: { id: removedBefore.id }, data: { removing: true } });
      await fail(target.id);
      await fail(removedBefore.id);

      expect(await inProject()).toEqual([]);
      expect(await everywhere()).toEqual([expect.objectContaining({ subjectId: global.id, projectSlug: null })]);

      await deleteSecret(global.id, GLOBAL);

      expect(await db.secretCiTarget.findMany({ select: { secretId: true, globalSecret: true } }))
        .toEqual([{ secretId: null, globalSecret: true }, { secretId: null, globalSecret: true }]);
      expect(await inProject()).toEqual([]);
      expect((await everywhere()).map((item) => item.subjectType)).toEqual(['ci_target', 'ci_target']);
    });

    it('shows the project the copy its own deleted secret could not remove', async () => {
      const secret = await createSecret();
      const target = await add(secret.id, PROJECT, { name: 'LEFT_BEHIND' });
      await fail(target.id);

      await deleteSecret(secret.id);

      const expected = [expect.objectContaining({
        subjectType: 'ci_target', subjectId: target.id, subjectName: 'LEFT_BEHIND', projectSlug: 'web',
      })];
      expect(await inProject()).toEqual(expected);
      expect(await everywhere()).toEqual(expected);
      // The other project of the workspace is told nothing.
      expect(await attention('/api/projects/ops/fleet/dashboard')).toEqual([]);
    });

    it('selects in the query exactly the rows the attention rule reports', async () => {
      const now = new Date();
      const own = await createSecret();
      const global = await createSecret(GLOBAL);
      const ages = [14, 16].map((minutes) => new Date(now.getTime() - minutes * 60_000));
      const holders = [
        { secretId: own.id, globalSecret: false }, { secretId: global.id, globalSecret: true },
        { secretId: null, globalSecret: false }, { secretId: null, globalSecret: true },
      ];
      const rows = holders.flatMap((holder) => [world.repoId, world.foreignRepoId].flatMap((repoId) =>
        ['provider_error', 'token_invalid'].flatMap((lastError) =>
          ages.map((failingSince) => ({ ...holder, repoId, lastError, failingSince })))));
      await db.secretCiTarget.createMany({
        data: rows.map((row, index) => ({
          ...row, kind: 'GITHUB_REPO', name: `M${index}`, nameLookup: `M${index}`, createdById: world.ids.root,
          removing: row.secretId === null, lastErrorAt: now,
        })),
      });
      const repository = app.get(PrismaCiTargetRepository, { strict: false });
      const everything = await repository.listFailing({ projectId: null, temporarySince: now, limit: 200 });
      expect(everything).toHaveLength(rows.length);

      for (const scope of [
        { kind: 'global' }, { kind: 'project', projectId: world.projectId },
        { kind: 'project', projectId: world.opsProjectId },
      ] as const) {
        const selected = await app.get(CiSyncFailureReader, { strict: false })
          .failing(scope.kind === 'global' ? null : scope.projectId, now);
        const reported = everything.filter((target) => isReported(target, scope, now));
        expect(selected.map((row) => row.id).sort()).toEqual(reported.map((row) => row.id).sort());
        expect(reported.length).toBeGreaterThan(0);
      }
    });

    it('reports a deleted project for a global secret only, and does not count the rest against the limit', async () => {
      const gone = await db.project.create({ data: { name: 'Gone', slug: 'gone', key: 'GONE' } });
      const repo = await db.fleetRepo.create({
        data: {
          projectId: gone.id, provider: 'github', owner: 'acme', name: 'gone', defaultBranch: 'main',
          createdById: world.ids.root,
        },
      });
      const global = await createSecret(GLOBAL);
      const own = await createSecret();
      await db.secret.update({ where: { id: own.id }, data: { projectId: gone.id, scopeKey: gone.id } });
      await db.project.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
      const rows = (secretId: string, prefix: string, count: number, globalSecret: boolean, failingSince: Date) =>
        db.secretCiTarget.createMany({
          data: Array.from({ length: count }, (_value, index) => ({
            secretId, repoId: repo.id, kind: 'GITHUB_REPO', name: `${prefix}_${index}`,
            nameLookup: `${prefix}_${index}`, createdById: world.ids.root, globalSecret,
            lastError: 'project_deleted', lastErrorAt: new Date(), failingSince,
          })),
        });
      await rows(own.id, 'UNREACHABLE', 205, false, LONG_AGO);
      await rows(global.id, 'SHARED', 1, true, new Date('2026-02-01T00:00:00.000Z'));

      expect(await everywhere()).toEqual([expect.objectContaining({
        subjectId: global.id, failure: 'project_deleted', failedTargets: 1, repos: ['acme/gone'],
      })]);
      expect(await inProject()).toEqual([]);
    });

    it('reads at most 200 failed targets, counted after the scope of the dashboard is applied', async () => {
      const global = await createSecret(GLOBAL);
      const own = await createSecret();
      const rows = (secretId: string, prefix: string, count: number, globalSecret: boolean, failingSince: Date) =>
        db.secretCiTarget.createMany({
          data: Array.from({ length: count }, (_value, index) => ({
            secretId, repoId: world.repoId, kind: 'GITHUB_REPO', name: `${prefix}_${index}`,
            nameLookup: `${prefix}_${index}`, createdById: world.ids.root, globalSecret,
            lastError: 'permission_missing', lastErrorAt: new Date(), failingSince,
          })),
        });
      await rows(global.id, 'OLDER', 205, true, LONG_AGO);
      await rows(own.id, 'OWN', 1, false, new Date('2026-02-01T00:00:00.000Z'));

      expect(await inProject()).toEqual([expect.objectContaining({ subjectId: own.id, failedTargets: 1 })]);
      expect(await everywhere()).toEqual([expect.objectContaining({ subjectId: global.id, failedTargets: 200 })]);
    });
  });
});

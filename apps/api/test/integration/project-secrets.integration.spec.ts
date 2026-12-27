/**
 * secret-store-core: a project's own secrets (PROJECT and REPO) over HTTP. Writes are for people with the
 * project key and a fresh proof of identity; the developer roles read names and levels only.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/project-secrets.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { grantKeys } from '../../src/approvals/test-helpers/approval-fixtures';
import { PermissionCache } from '../../src/permissions/permission-cache';
import { grantRole } from '../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb } from '../helpers/action-context';
import { apiSentence } from '../helpers/api-sentence';
import { rosterFleetAgent, seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../helpers/fleet-fixtures';
import { data, resetThrottle, TEST_PASSWORD } from '../helpers/http-app';
import { resetDb } from '../helpers/reset-db';
import { bootSecretStoreApp, type SecretStoreApp } from '../helpers/secret-store-fixture';
import { canRunDbTests } from '../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

const ROUTE = '/api/projects/web/secrets';
const GLOBAL = '/api/fleet/secrets';
const SENTINEL = 'sentinel-project-secret-value';
const ROTATED = 'sentinel-project-rotated-value';

interface SecretRow {
  id: string;
  scope: string;
  projectId: string | null;
  repoId: string | null;
  name: string;
  version: number;
}

const proof = { password: TEST_PASSWORD };
const body = (over: Record<string, unknown> = {}) => ({ name: 'BUILD_VALUE', level: 'STANDARD', value: SENTINEL, ...proof, ...over });

describeIntegration('PROJECT and REPO secrets API (PG)', () => {
  let stores: SecretStoreApp;
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;

  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  /** `viewer` also holds the project-admin role on `web`: the routes' Project Admin. */
  const admin = () => auth(world.tokens.viewer);
  const create = (payload: object, headers = admin()) => request(server()).post(ROUTE).set(headers).send(payload);
  const patch = (id: string, payload: object, headers = admin()) => request(server()).patch(`${ROUTE}/${id}`).set(headers).send(payload);
  const remove = (id: string, headers = admin()) => request(server()).delete(`${ROUTE}/${id}`).set(headers).send(proof);
  const list = async (headers = admin()) =>
    data<{ records: SecretRow[] }>(await request(server()).get(ROUTE).set(headers).expect(200)).records;
  const created = async (over: Record<string, unknown> = {}) => data<SecretRow>(await create(body(over)).expect(201));

  beforeAll(async () => {
    await resetDb();
    stores = await bootSecretStoreApp();
    app = stores.app;
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    // Granted before `viewer` makes its first project request, so the cold effective-key cache holds it.
    await grantRole(db, { type: 'USER', id: world.ids.viewer }, 'project-admin', world.projectId);
  }, 90_000);

  afterAll(async () => { await stores?.close(); });

  beforeEach(async () => {
    for (const row of await db.secret.findMany()) {
      resetThrottle(app);
      const url = row.projectId === null ? `${GLOBAL}/${row.id}` : `${ROUTE}/${row.id}`;
      await request(server()).delete(url).set(auth(world.tokens.root)).send(proof).expect(200);
    }
    await db.fleetActivity.deleteMany();
    await db.auditEntry.deleteMany();
    resetThrottle(app);
  });

  it('creates a PROJECT and a REPO secret and lists both without their value', async () => {
    const project = await created();
    const repo = await created({ name: 'REPO_VALUE', repoId: world.repoId });

    expect(project).toMatchObject({ scope: 'PROJECT', projectId: world.projectId, repoId: null });
    expect(repo).toMatchObject({ scope: 'REPO', projectId: world.projectId, repoId: world.repoId });
    const listed = await list();
    expect(listed.map(({ id }) => id).sort()).toEqual([project.id, repo.id].sort());
    expect(JSON.stringify(listed)).not.toContain(SENTINEL);
    expect(stores.fake.keys('everyday')).toHaveLength(2);
  });

  it("answers 404 for a repoId of another project", async () => {
    await create(body({ repoId: world.foreignRepoId })).expect(404);

    expect(await db.secret.count()).toBe(0);
  });

  it('lets a developer of the project list but not create', async () => {
    await created();

    expect(await list(auth(world.tokens.dev))).toHaveLength(1);
    await create(body({ name: 'DEV_VALUE' }), auth(world.tokens.dev)).expect(403);
    expect(await db.secret.count()).toBe(1);
  });

  it('refuses a user with no grant in the project', async () => {
    await request(server()).get(ROUTE).set(auth(world.tokens.outsider)).expect(403);
  });

  it('refuses a create without a proof', async () => {
    await create(body({ password: undefined })).expect(403);

    expect(await db.secret.count()).toBe(0);
  });

  it('rotates the value and moves the secret between the project and a repo', async () => {
    const row = await created();

    const rotated = data<SecretRow>(await patch(row.id, { value: ROTATED, ...proof }).expect(200));
    const moved = data<SecretRow>(await patch(row.id, { repoId: world.repoId, ...proof }).expect(200));
    const back = data<SecretRow>(await patch(row.id, { repoId: null, ...proof }).expect(200));

    expect(rotated.version).toBe(2);
    expect(moved).toMatchObject({ scope: 'REPO', repoId: world.repoId });
    expect(back).toMatchObject({ scope: 'PROJECT', repoId: null });
    const keys = stores.fake.keys('everyday');
    expect(keys).toHaveLength(1);
    expect(stores.fake.valueOf('everyday', keys[0] as string)).toBe(ROTATED);
  });

  it('holds a secret with a CI target to its delivery and scope, and drops the row on a delete that keeps the copy', async () => {
    const row = await created({ deliveries: ['CI_SECRET'] });
    const other = await db.fleetRepo.create({
      data: {
        projectId: world.projectId, provider: 'github', owner: 'acme', name: 'ci-only', defaultBranch: 'main',
        createdById: world.ids.root,
      },
    });
    await db.secretCiTarget.create({
      data: {
        secretId: row.id, repoId: other.id, kind: 'GITHUB_REPO', name: 'BUILD_VALUE', nameLookup: 'BUILD_VALUE',
        createdById: world.ids.root,
      },
    });

    const delivery = await patch(row.id, { deliveries: [], ...proof }).expect(409);
    const scope = await patch(row.id, { repoId: world.repoId, ...proof }).expect(409);
    await request(server()).delete(`${ROUTE}/${row.id}`).set(admin())
      .send({ ...proof, keepForgeCopies: 'no' }).expect(400);
    await request(server()).delete(`${ROUTE}/${row.id}`).set(admin())
      .send({ ...proof, keepForgeCopies: true }).expect(200);

    expect(delivery.body.message).toBe(apiSentence('fleet', ['secrets', 'hasTargets', '409']));
    expect(scope.body.message).toBe(apiSentence('fleet', ['secrets', 'targetOutOfScope', '409']));
    expect(await db.secretCiTarget.count()).toBe(0);
    expect(await db.outboxEvent.count({ where: { type: 'secret_ci_sync' } })).toBe(0);
  });

  it('creates a masked project secret and changes its hosts', async () => {
    const row = await created({ level: 'STANDARD', deliveries: ['MASKED_VARIABLE'], maskHosts: ['api.example.com'] });

    const changed = await patch(row.id, { maskHosts: ['eu.example.com'], ...proof }).expect(200);

    expect(data(changed)).toMatchObject({ deliveries: ['MASKED_VARIABLE'], maskHosts: ['eu.example.com'] });
    expect((await db.secret.findUniqueOrThrow({ where: { id: row.id } })).maskHosts).toEqual(['eu.example.com']);
    expect(JSON.stringify(changed.body)).not.toContain(SENTINEL);
  });

  it('refuses a patch that names the level', async () => {
    const row = await created();

    await patch(row.id, { level: 'LOW', disabled: true, ...proof }).expect(400);
  });

  it('answers 404 to a PATCH and a DELETE of a GLOBAL id', async () => {
    const global = data<SecretRow>(
      await request(server()).post(GLOBAL).set(auth(world.tokens.root)).send(body()).expect(201),
    );

    await patch(global.id, { disabled: true, ...proof }, auth(world.tokens.root)).expect(404);
    await remove(global.id, auth(world.tokens.root)).expect(404);

    expect(await db.secret.count({ where: { id: global.id, disabledAt: null } })).toBe(1);
  });

  it('answers 404 to a PATCH and a DELETE of another project secret, which is unchanged', async () => {
    const foreign = data<SecretRow>(
      await request(server()).post('/api/projects/ops/secrets').set(auth(world.tokens.root)).send(body()).expect(201),
    );
    try {
      const before = await db.secret.findUniqueOrThrow({ where: { id: foreign.id } });

      for (const headers of [admin(), auth(world.tokens.root)]) {
        resetThrottle(app);
        await patch(foreign.id, { value: ROTATED, disabled: true, ...proof }, headers).expect(404);
        await remove(foreign.id, headers).expect(404);
      }

      expect(await db.secret.findUniqueOrThrow({ where: { id: foreign.id } })).toEqual(before);
      const keys = stores.fake.keys('everyday');
      expect(keys).toHaveLength(1);
      expect(stores.fake.valueOf('everyday', keys[0] as string)).toBe(SENTINEL);
    } finally {
      // The shared clean-up deletes through the `web` routes, so this row goes through its own.
      resetThrottle(app);
      await request(server()).delete(`/api/projects/ops/secrets/${foreign.id}`)
        .set(auth(world.tokens.root)).send(proof).expect(200);
    }
  });

  it.each([
    ['POST', (_id: string) => request(server()).post(ROUTE), { name: 'SECOND_VALUE', level: 'STANDARD', value: ROTATED }],
    ['PATCH', (id: string) => request(server()).patch(`${ROUTE}/${id}`), { value: ROTATED }],
    ['DELETE', (id: string) => request(server()).delete(`${ROUTE}/${id}`), {}],
  ])('%s asks a person for a proof and answers 401 to an agent holding the key', async (_method, call, payload) => {
    const row = await created();
    const agent = await seedFleetHttpAgent(server(), world.tokens.root);
    await rosterFleetAgent(db, agent.id, world.projectId);
    await grantKeys(
      db,
      { type: 'AGENT', id: agent.id },
      ['project.secret.read', 'project.secret.create', 'project.secret.update', 'project.secret.delete'],
      world.projectId,
    );
    await app.get(PermissionCache).invalidate();
    // The key works and the grant is live, so the 401 below comes from the proof rule.
    await request(server()).get(ROUTE).set(auth(agent.apiKey)).expect(200);

    resetThrottle(app);
    const without = await call(row.id).set(admin()).send(payload).expect(403);
    expect(without.body.message).toBe(apiSentence('auth', ['identityProofRequired', '40003']));
    resetThrottle(app);
    await call(row.id).set(auth(agent.apiKey)).send({ ...payload, ...proof }).expect(401);

    expect(await list()).toEqual([expect.objectContaining({ id: row.id, version: 1 })]);
    expect(await db.secret.count()).toBe(1);
  });

  it('records one audit entry and one activity row per successful write, neither holding the value', async () => {
    const row = await created();
    await patch(row.id, { value: ROTATED, ...proof }).expect(200);
    await remove(row.id).expect(200);

    const audits = await db.auditEntry.findMany({ where: { resourceId: row.id }, orderBy: { createdAt: 'asc' } });
    const activities = await db.fleetActivity.findMany({ where: { entityId: row.id }, orderBy: { createdAt: 'asc' } });

    expect(audits.map(({ key, projectId }) => [key, projectId])).toEqual([
      ['project.secret.create', world.projectId],
      ['project.secret.update', world.projectId],
      ['project.secret.delete', world.projectId],
    ]);
    expect(activities.map(({ action }) => action)).toEqual(['secret.created', 'secret.rotated', 'secret.deleted']);
    const stored = JSON.stringify([await db.auditEntry.findMany(), await db.fleetActivity.findMany()]);
    expect(stored).not.toContain(SENTINEL);
    expect(stored).not.toContain(ROTATED);
  });
});

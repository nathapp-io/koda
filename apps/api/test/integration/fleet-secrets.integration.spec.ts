/**
 * secret-store-core: the GLOBAL secret routes over HTTP. They are for people: every write needs a fresh
 * proof of identity, and no route answers a value. The store is the real adapter against an in-process
 * OpenBao.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet-secrets.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { grantKeys } from '../../src/approvals/test-helpers/approval-fixtures';
import { PermissionCache } from '../../src/permissions/permission-cache';
import { fixtureDb } from '../helpers/action-context';
import { apiSentence } from '../helpers/api-sentence';
import { seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../helpers/http-app';
import { resetDb } from '../helpers/reset-db';
import { bootSecretStoreApp, SECRET_STORES_ENV, type SecretStoreApp } from '../helpers/secret-store-fixture';
import { canRunDbTests } from '../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

const ROUTE = '/api/fleet/secrets';
const SENTINEL = 'sentinel-global-secret-value';
const ROTATED = 'sentinel-global-rotated-value';

interface SecretRow {
  id: string;
  scope: string;
  projectId: string | null;
  repoId: string | null;
  name: string;
  level: string;
  deliveries: string[];
  maskHosts: string[];
  version: number;
  disabled: boolean;
}

const proof = { password: TEST_PASSWORD };
const body = (over: Record<string, unknown> = {}) => ({ name: 'DEPLOY_VALUE', level: 'LOW', value: SENTINEL, ...proof, ...over });

describeIntegration('GLOBAL secrets API (PG)', () => {
  let stores: SecretStoreApp;
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;

  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const root = () => auth(world.tokens.root);
  const create = (payload: object, token = world.tokens.root) => request(server()).post(ROUTE).set(auth(token)).send(payload);
  const patch = (id: string, payload: object) => request(server()).patch(`${ROUTE}/${id}`).set(root()).send(payload);
  const remove = (id: string, payload: object = proof) => request(server()).delete(`${ROUTE}/${id}`).set(root()).send(payload);
  const list = async () =>
    data<{ records: SecretRow[] }>(await request(server()).get(ROUTE).set(root()).expect(200)).records;
  const created = async (over: Record<string, unknown> = {}) => data<SecretRow>(await create(body(over)).expect(201));

  beforeAll(async () => {
    await resetDb();
    stores = await bootSecretStoreApp();
    app = stores.app;
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
  }, 90_000);

  afterAll(async () => { await stores?.close(); });

  beforeEach(async () => {
    stores.fake.setMode('ok');
    // Through the route, so the store is emptied with the rows.
    for (const row of await db.secret.findMany()) {
      resetThrottle(app);
      const url = row.projectId === null ? `${ROUTE}/${row.id}` : `/api/projects/web/secrets/${row.id}`;
      await request(server()).delete(url).set(root()).send(proof).expect(200);
    }
    await db.fleetActivity.deleteMany();
    await db.auditEntry.deleteMany();
    resetThrottle(app);
  });

  it('creates with a password proof, answers no value, holds the value in the store and lists the row', async () => {
    const response = await create(body()).expect(201);

    const row = data<SecretRow>(response);
    expect(row).toMatchObject({ scope: 'GLOBAL', projectId: null, repoId: null, name: 'DEPLOY_VALUE', level: 'LOW', version: 1 });
    expect(row).not.toHaveProperty('value');
    expect(row).not.toHaveProperty('storeKey');
    expect(JSON.stringify(response.body)).not.toContain(SENTINEL);
    const keys = stores.fake.keys('everyday');
    expect(keys).toHaveLength(1);
    expect(stores.fake.valueOf('everyday', keys[0] as string)).toBe(SENTINEL);
    expect((await list()).map(({ id }) => id)).toEqual([row.id]);
  });

  it('refuses a create without a proof or with a wrong password', async () => {
    const without = await create(body({ password: undefined })).expect(403);
    expect(without.body.message).toBe(apiSentence('auth', ['identityProofRequired', '40003']));
    const wrong = await create(body({ password: 'not-the-password' })).expect(403);
    expect(wrong.body.message).toBe(apiSentence('auth', ['currentPasswordWrong', '40003']));
    expect(await db.secret.count()).toBe(0);
    expect(stores.fake.keys('everyday')).toEqual([]);
  });

  it('refuses an agent key that holds the permission, which has no identity to prove', async () => {
    const agent = await seedFleetHttpAgent(server(), world.tokens.root);
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['fleet.secret.create'], null);
    await app.get(PermissionCache).invalidate();

    await create(body(), agent.apiKey).expect(401);

    expect(await db.secret.count()).toBe(0);
  });

  it('refuses a user without the permission before any proof is judged', async () => {
    const response = await create(body({ password: undefined }), world.tokens.dev).expect(403);

    expect(response.body.message).toBe(apiSentence('permissions', ['40003']));
    await request(server()).get(ROUTE).set(auth(world.tokens.dev)).expect(403);
    expect(await db.secret.count()).toBe(0);
  });

  it('refuses an invalid body, without echoing the value', async () => {
    for (const over of [{ level: 'TOP' }, { name: 7 }, { deliveries: ['EMAIL'] }, { value: [SENTINEL] }, { value: 'a\ud800b' }]) {
      resetThrottle(app);
      const response = await create(body(over)).expect(400);
      expect(JSON.stringify(response.body)).not.toContain(SENTINEL);
    }
    expect(await db.secret.count()).toBe(0);
    expect(stores.fake.keys('everyday')).toEqual([]);
  });

  it('refuses a duplicate name at the same scope and allows it in a project', async () => {
    await created();

    const duplicate = await create(body()).expect(409);
    expect(duplicate.body.message).toBe(apiSentence('fleet', ['secrets', 'duplicate', '409']));
    await request(server()).post('/api/projects/web/secrets').set(root()).send(body()).expect(201);
  });

  it('rotates the value: version 2 and one key in the store holding the new value', async () => {
    const row = await created();

    const rotated = data<SecretRow>(await patch(row.id, { value: ROTATED, ...proof }).expect(200));

    expect(rotated.version).toBe(2);
    const keys = stores.fake.keys('everyday');
    expect(keys).toHaveLength(1);
    expect(stores.fake.valueOf('everyday', keys[0] as string)).toBe(ROTATED);
  });

  it('changes only what a patch names', async () => {
    const row = await created();

    const updated = data<SecretRow>(await patch(row.id, { deliveries: ['JOB_VARIABLE'], disabled: true, ...proof }).expect(200));

    expect(updated).toMatchObject({ deliveries: ['JOB_VARIABLE'], disabled: true, version: 1 });
  });

  it('refuses to change the level, even beside a change that is allowed', async () => {
    const row = await created();

    for (const payload of [{ level: 'STANDARD' }, { level: 'STANDARD', disabled: true }, { level: null, value: ROTATED }]) {
      resetThrottle(app);
      await patch(row.id, { ...payload, ...proof }).expect(400);
    }

    expect((await list())[0]).toMatchObject({ level: 'LOW', version: 1, disabled: false });
  });

  it('answers 503 levelUnbound for the high level', async () => {
    const response = await create(body({ level: 'HIGH' })).expect(503);

    expect(response.body.message).toBe(apiSentence('fleet', ['secrets', 'levelUnbound', '503']));
    expect(await db.secret.count()).toBe(0);
  });

  it('deletes with the proof in the body, leaving no row and no value', async () => {
    const row = await created();

    const response = await remove(row.id).expect(200);

    expect(data(response)).toEqual({ deleted: true });
    expect(await list()).toEqual([]);
    expect(stores.fake.keys('everyday')).toEqual([]);
  });

  it.each(['yes', 'false', 1, null])('refuses keepForgeCopies %j with 400 and keeps the secret', async (value) => {
    const row = await created();

    await remove(row.id, { ...proof, keepForgeCopies: value }).expect(400);

    expect(await db.secret.count()).toBe(1);
  });

  it('accepts keepForgeCopies on the delete of a secret without targets', async () => {
    const row = await created();

    await remove(row.id, { ...proof, keepForgeCopies: true }).expect(200);

    expect(await db.secret.count()).toBe(0);
  });

  it('refuses a delete without a proof and keeps the secret', async () => {
    const row = await created();

    await remove(row.id, {}).expect(403);

    expect(await db.secret.count()).toBe(1);
    expect(stores.fake.keys('everyday')).toHaveLength(1);
  });

  it('writes no row while the store is locked, and still lists', async () => {
    stores.fake.setMode('locked');

    const response = await create(body()).expect(503);

    expect(response.body.message).toBe(apiSentence('fleet', ['secrets', 'storeUnavailable', '503']));
    expect(await list()).toEqual([]);
    expect(await db.secret.count()).toBe(0);
  });

  it('records one audit entry and one activity row per successful write, neither holding the value', async () => {
    const row = await created();
    await patch(row.id, { value: ROTATED, ...proof }).expect(200);
    await patch(row.id, { disabled: true, ...proof }).expect(200);
    await remove(row.id).expect(200);

    const audits = await db.auditEntry.findMany({ where: { resourceId: row.id }, orderBy: { createdAt: 'asc' } });
    const activities = await db.fleetActivity.findMany({ where: { entityId: row.id }, orderBy: { createdAt: 'asc' } });

    expect(audits.map(({ key }) => key)).toEqual([
      'fleet.secret.create', 'fleet.secret.update', 'fleet.secret.update', 'fleet.secret.delete',
    ]);
    expect(activities.map(({ action }) => action)).toEqual([
      'secret.created', 'secret.rotated', 'secret.updated', 'secret.deleted',
    ]);
    const stored = JSON.stringify([await db.auditEntry.findMany(), await db.fleetActivity.findMany()]);
    expect(stored).not.toContain(SENTINEL);
    expect(stored).not.toContain(ROTATED);
  });

  it.each([
    ['POST', (_id: string) => request(server()).post(ROUTE), { name: 'SECOND_VALUE', level: 'LOW', value: ROTATED }],
    ['PATCH', (id: string) => request(server()).patch(`${ROUTE}/${id}`), { value: ROTATED }],
    ['DELETE', (id: string) => request(server()).delete(`${ROUTE}/${id}`), {}],
  ])('%s asks a person for a proof and answers 401 to an agent holding the key', async (_method, call, payload) => {
    const row = await created();
    const agent = await seedFleetHttpAgent(server(), world.tokens.root);
    await grantKeys(
      db,
      { type: 'AGENT', id: agent.id },
      ['fleet.secret.read', 'fleet.secret.create', 'fleet.secret.update', 'fleet.secret.delete'],
      null,
    );
    await app.get(PermissionCache).invalidate();
    // The key works and the grant is live, so the 401 below comes from the proof rule.
    await request(server()).get(ROUTE).set(auth(agent.apiKey)).expect(200);

    resetThrottle(app);
    const without = await call(row.id).set(root()).send(payload).expect(403);
    expect(without.body.message).toBe(apiSentence('auth', ['identityProofRequired', '40003']));
    resetThrottle(app);
    await call(row.id).set(auth(agent.apiKey)).send({ ...payload, ...proof }).expect(401);

    expect(await list()).toEqual([expect.objectContaining({ id: row.id, version: 1 })]);
    expect(await db.secret.count()).toBe(1);
  });

  describe('masked secrets', () => {
    const masked = { level: 'STANDARD', deliveries: ['MASKED_VARIABLE'], maskHosts: ['API.Example.com'] };

    it('creates, changes the hosts and reads one, with the value in no response', async () => {
      const response = await create(body(masked)).expect(201);
      const row = data<SecretRow>(response);
      expect(row).toMatchObject({ deliveries: ['MASKED_VARIABLE'], maskHosts: ['api.example.com'], version: 1 });

      const changed = await patch(row.id, { maskHosts: ['eu.example.com', 'api.example.com'], ...proof }).expect(200);
      expect(data<SecretRow>(changed)).toMatchObject({ maskHosts: ['eu.example.com', 'api.example.com'], version: 1 });
      const listed = await request(server()).get(ROUTE).set(root()).expect(200);
      expect(data<{ records: SecretRow[] }>(listed).records[0]?.maskHosts).toEqual(['eu.example.com', 'api.example.com']);
      expect(JSON.stringify([response.body, changed.body, listed.body])).not.toContain(SENTINEL);

      const activity = await db.fleetActivity.findFirstOrThrow({ where: { entityId: row.id, action: 'secret.updated' } });
      expect(activity.payload).toMatchObject({ maskHosts: ['eu.example.com', 'api.example.com'] });
      expect(JSON.stringify(activity)).not.toContain(SENTINEL);
    });

    it('turns masking on for the stored value and off again', async () => {
      const row = await created({ level: 'STANDARD' });

      const on = await patch(row.id, { deliveries: ['MASKED_VARIABLE'], maskHosts: ['api.example.com'], ...proof }).expect(200);
      expect(data<SecretRow>(on)).toMatchObject({ maskHosts: ['api.example.com'], version: 1 });
      const off = await patch(row.id, { deliveries: [], ...proof }).expect(200);
      expect(data<SecretRow>(off)).toMatchObject({ deliveries: [], maskHosts: [] });
      expect(JSON.stringify([on.body, off.body])).not.toContain(SENTINEL);
    });

    it('refuses bad hosts and a value that cannot be masked, without echoing the value', async () => {
      for (const over of [
        { maskHosts: undefined }, { maskHosts: ['localhost'] }, { maskHosts: 'api.example.com' }, { maskHosts: [7] },
        { deliveries: [] }, { value: `${SENTINEL}\n` },
      ]) {
        resetThrottle(app);
        const response = await create(body({ ...masked, ...over })).expect(400);
        expect(JSON.stringify(response.body)).not.toContain(SENTINEL);
      }
      expect(await db.secret.count()).toBe(0);
      expect(stores.fake.keys('everyday')).toEqual([]);
    });

    it('asks for a proof of identity to create one or change its hosts', async () => {
      const refused = await create(body({ ...masked, password: undefined })).expect(403);
      expect(refused.body.message).toBe(apiSentence('auth', ['identityProofRequired', '40003']));
      const row = await created(masked);

      resetThrottle(app);
      const without = await patch(row.id, { maskHosts: ['eu.example.com'] }).expect(403);
      expect(without.body.message).toBe(apiSentence('auth', ['identityProofRequired', '40003']));
      const wrong = await patch(row.id, { maskHosts: ['eu.example.com'], password: 'not-the-password' }).expect(403);
      expect(wrong.body.message).toBe(apiSentence('auth', ['currentPasswordWrong', '40003']));

      expect((await list())[0]?.maskHosts).toEqual(['api.example.com']);
    });
  });

  describe('store status', () => {
    const STORES = '/api/fleet/secret-stores';
    const status = () => request(server()).get(STORES).set(root()).expect(200);
    const bindings = [
      { level: 'LOW', storeId: 'bao', offBoundStore: 0 },
      { level: 'STANDARD', storeId: 'bao', offBoundStore: 0 },
      { level: 'HIGH', storeId: null, offBoundStore: 0 },
    ];

    it('reports the stores and the level bindings, with no address, mount or path', async () => {
      await created();

      const response = await status();

      expect(data(response)).toEqual({
        stores: [{ id: 'bao', kind: 'openbao', reachable: true, locked: false }],
        bindings,
      });
      const serialised = JSON.stringify(response.body);
      expect(serialised).not.toContain(stores.fake.address);
      expect(serialised).not.toContain('everyday');
      expect(serialised).not.toContain(stores.tokenFile);
      expect(serialised).not.toContain(stores.fake.token);
    });

    it('reports a locked store', async () => {
      stores.fake.setMode('locked');

      const response = await status();

      expect(data<{ stores: unknown[] }>(response).stores).toEqual([
        { id: 'bao', kind: 'openbao', reachable: true, locked: true },
      ]);
    });

    it('refuses a user without fleet.secret.read', async () => {
      const response = await request(server()).get(STORES).set(auth(world.tokens.dev)).expect(403);

      expect(response.body.message).toBe(apiSentence('permissions', ['40003']));
    });
  });

  describe('with no store configured', () => {
    let bare: NathApplication;

    beforeAll(async () => {
      const previous = process.env[SECRET_STORES_ENV];
      delete process.env[SECRET_STORES_ENV];
      try {
        bare = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
      } finally {
        if (previous !== undefined) process.env[SECRET_STORES_ENV] = previous;
      }
    }, 90_000);

    afterAll(async () => { await bare?.close(); });

    it('still lists, and answers 503 levelUnbound to a create', async () => {
      // The session is a database row, so the token of the first boot signs in here too.
      await request(bare.getHttpServer()).get(ROUTE).set(root()).expect(200);

      const response = await request(bare.getHttpServer()).post(ROUTE).set(root()).send(body()).expect(503);

      expect(response.body.message).toBe(apiSentence('fleet', ['secrets', 'levelUnbound', '503']));
      expect(await db.secret.count()).toBe(0);
    });
  });
});

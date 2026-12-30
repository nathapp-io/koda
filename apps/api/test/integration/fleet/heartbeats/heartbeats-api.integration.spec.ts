/**
 * US-003: the heartbeat admin routes (`/api/fleet/heartbeats`) against a started application and
 * real PostgreSQL.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/heartbeats/heartbeats-api.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { grantKeys } from '../../../../src/approvals/test-helpers/approval-fixtures';
import { HEARTBEATS_MAX } from '../../../../src/fleet/heartbeats/domain/heartbeat.domain';
import { PermissionCache } from '../../../../src/permissions/permission-cache';
import { fixtureDb } from '../../../helpers/action-context';
import { seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 60_000 });

const BEATS = '/api/fleet/heartbeats';
const PING = '/api/heartbeats/ping';
const TOKEN_HEADER = 'X-Heartbeat-Token';

const AUDIT_CREATE = 'fleet.heartbeat.create';
const AUDIT_UPDATE = 'fleet.heartbeat.update';
const AUDIT_ROTATE = 'fleet.heartbeat.token.rotate';
const AUDIT_DELETE = 'fleet.heartbeat.delete';

const MINUTE = 60;
const HOUR = 3600;
const GRACE = 300;

interface HeartbeatView {
  id: string;
  name: string;
  intervalSec: number;
  graceSec: number;
  state: string;
  dueAt: string;
  lastPingAt: string | null;
  lastPingOk: boolean | null;
  createdAt: string;
}

interface HeartbeatList {
  generatedAt: string;
  heartbeats: HeartbeatView[];
}

interface HeartbeatCreated {
  heartbeat: HeartbeatView;
  token: string;
}

describeIntegration('fleet heartbeats API (PG) (US-003)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  /** An agent that holds `fleet.heartbeat.delete` globally. */
  let agent: { id: string; slug: string; apiKey: string };
  let seq = 0;

  const bearer = (token: string): { Authorization: string } => ({ Authorization: `Bearer ${token}` });
  const asRoot = (): { Authorization: string } => bearer(world.tokens.root);
  /** A user of the installation with no global grant: the viewer of the `web` project. */
  const withoutKeys = (): { Authorization: string } => bearer(world.tokens.viewer);

  const list = (token = world.tokens.root) => request(server).get(BEATS).set(bearer(token));
  const create = (body: object, token = world.tokens.root) =>
    request(server).post(BEATS).set(bearer(token)).send(body);
  const patch = (id: string, body: object, token = world.tokens.root) =>
    request(server).patch(`${BEATS}/${id}`).set(bearer(token)).send(body);
  const rotate = (id: string, token = world.tokens.root) =>
    request(server).post(`${BEATS}/${id}/token`).set(bearer(token)).send({});
  const remove = (id: string, token = world.tokens.root) =>
    request(server).delete(`${BEATS}/${id}`).set(bearer(token));
  const ping = (token: string) => request(server).post(PING).set(TOKEN_HEADER, token);

  const heartbeatOf = async (id: string): Promise<HeartbeatView> => {
    const body = data<HeartbeatList>(await list().expect(200));
    const found = body.heartbeats.find((beat) => beat.id === id);
    if (!found) throw new Error(`no heartbeat ${id} in the list`);
    return found;
  };

  /** One heartbeat created through the route, with the token it answered. */
  const createBeat = async (over: Partial<{ name: string; intervalSec: number; graceSec: number }> = {}) => {
    const body = data<HeartbeatCreated>(await create({
      name: over.name ?? `nightly-backup-${++seq}`,
      intervalSec: over.intervalSec ?? HOUR,
      graceSec: over.graceSec ?? GRACE,
    }).expect(201));
    return body;
  };

  /** The policy that makes an agent's write wait for a person. */
  const humanAgentPolicy = (key: string): Promise<unknown> => db.approvalPolicy.create({
    data: {
      selector: `*|${key}|type:AGENT`, projectId: null, permissionPattern: key,
      principalType: 'AGENT', mode: 'human', updatedByType: 'SYSTEM', updatedById: 'test',
    },
  });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server, db);

    agent = await seedFleetHttpAgent(server, world.tokens.root);
    await grantKeys(db, { type: 'AGENT', id: agent.id }, [AUDIT_DELETE], null);
    await app.get(PermissionCache).invalidate();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    await db.auditEntry.deleteMany();
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.approvalPolicy.deleteMany();
    await db.heartbeat.deleteMany();
    resetThrottle(app);
  });

  it('AC-1: POST as a global admin answers 201 with a waiting heartbeat and a kh_ token', async () => {
    const res = await create({ name: 'nightly-backup', intervalSec: HOUR, graceSec: GRACE }).expect(201);
    const body = data<HeartbeatCreated>(res);

    expect(body.heartbeat).toMatchObject({
      name: 'nightly-backup', intervalSec: HOUR, graceSec: GRACE, state: 'waiting',
      lastPingAt: null, lastPingOk: null,
    });
    expect(body.heartbeat.id).toEqual(expect.any(String));
    expect(body.heartbeat.dueAt).toEqual(expect.any(String));
    expect(body.heartbeat.createdAt).toEqual(expect.any(String));
    expect(body.token).toMatch(/^kh_[0-9a-f]{64}$/);
  });

  it('AC-2: the token pings 204 and the heartbeat then reads ok in the list', async () => {
    const { heartbeat, token } = await createBeat({ name: 'nightly-backup' });

    await ping(token).expect(204);

    const view = await heartbeatOf(heartbeat.id);
    expect(view.state).toBe('ok');
    expect(view.lastPingOk).toBe(true);
    expect(view.lastPingAt).not.toBeNull();
  });

  it('AC-3: the list answers no token and no tokenHash', async () => {
    const { heartbeat, token } = await createBeat({ name: 'nightly-backup' });

    const res = await list().expect(200);
    const body = data<HeartbeatList>(res);
    const row = await db.heartbeat.findUniqueOrThrow({ where: { id: heartbeat.id } });

    expect(body.generatedAt).toEqual(expect.any(String));
    expect(body.heartbeats).toHaveLength(1);
    expect(body.heartbeats[0]).not.toHaveProperty('token');
    expect(body.heartbeats[0]).not.toHaveProperty('tokenHash');
    const serialised = JSON.stringify(body);
    expect(serialised).not.toContain(token);
    expect(serialised).not.toContain(row.tokenHash);
  });

  it('AC-4: POST with intervalSec 299 answers 400 and stores nothing', async () => {
    await create({ name: 'nightly-backup', intervalSec: 299, graceSec: GRACE }).expect(400);

    expect(await db.heartbeat.count()).toBe(0);
  });

  it('AC-5: POST and PATCH with the name of another heartbeat answer 409', async () => {
    await createBeat({ name: 'taken' });
    const other = await createBeat({ name: 'other' });

    await create({ name: 'taken', intervalSec: HOUR, graceSec: GRACE }).expect(409);

    await patch(other.heartbeat.id, { name: 'taken' }).expect(409);
    expect((await heartbeatOf(other.heartbeat.id)).name).toBe('other');
  });

  it('AC-6: POST answers 409 when 100 heartbeats exist', async () => {
    await db.heartbeat.createMany({
      data: Array.from({ length: HEARTBEATS_MAX }, (_, index) => ({
        name: `seeded-${String(index).padStart(3, '0')}`,
        tokenHash: `seeded-hash-${index}`,
        intervalSec: HOUR,
        graceSec: GRACE,
        expectedFrom: new Date('2027-03-01T00:00:00.000Z'),
      })),
    });

    await create({ name: 'one-too-many', intervalSec: HOUR, graceSec: GRACE }).expect(409);

    expect(await db.heartbeat.count()).toBe(HEARTBEATS_MAX);
  });

  it('AC-7: PATCH with a new intervalSec moves dueAt to now plus the new interval and grace', async () => {
    const { heartbeat } = await createBeat({ name: 'nightly-backup', intervalSec: MINUTE * 10 });

    const before = Date.now();
    const res = await patch(heartbeat.id, { intervalSec: HOUR }).expect(200);
    const view = data<HeartbeatView>(res);

    expect(view.intervalSec).toBe(HOUR);
    // expectedFrom moved to the write's now, so dueAt is now + interval + grace.
    const dueAt = new Date(view.dueAt).getTime();
    expect(dueAt - (before + (HOUR + GRACE) * 1000)).toBeGreaterThanOrEqual(-1000);
    expect(dueAt - (Date.now() + (HOUR + GRACE) * 1000)).toBeLessThanOrEqual(1000);
  });

  it('AC-8: PATCH with a new name and the stored interval and grace leaves dueAt as it was', async () => {
    const { heartbeat } = await createBeat({ name: 'nightly-backup' });
    const before = await heartbeatOf(heartbeat.id);

    const res = await patch(heartbeat.id, {
      name: 'renamed', intervalSec: before.intervalSec, graceSec: before.graceSec,
    }).expect(200);
    const view = data<HeartbeatView>(res);

    expect(view.name).toBe('renamed');
    expect(view.dueAt).toBe(before.dueAt);
  });

  it('AC-9: after the token route a ping with the earlier token answers 401', async () => {
    const { heartbeat, token } = await createBeat({ name: 'nightly-backup' });

    await rotate(heartbeat.id).expect(201);

    await ping(token).expect(401);
    expect((await heartbeatOf(heartbeat.id)).lastPingAt).toBeNull();
  });

  it('AC-10: after the token route a ping with the new token answers 204', async () => {
    const { heartbeat } = await createBeat({ name: 'nightly-backup' });

    const rotated = data<HeartbeatCreated>(await rotate(heartbeat.id).expect(201));
    expect(rotated.token).toMatch(/^kh_[0-9a-f]{64}$/);
    expect(rotated.heartbeat.id).toBe(heartbeat.id);

    await ping(rotated.token).expect(204);

    expect((await heartbeatOf(heartbeat.id)).state).toBe('ok');
  });

  it('AC-11: DELETE answers 204 and the list no longer answers the heartbeat', async () => {
    const { heartbeat } = await createBeat({ name: 'nightly-backup' });

    await remove(heartbeat.id).expect(204);

    const body = data<HeartbeatList>(await list().expect(200));
    expect(body.heartbeats.map((beat) => beat.id)).not.toContain(heartbeat.id);
    expect(await db.heartbeat.count()).toBe(0);
  });

  it('AC-12: PATCH, DELETE and the token route answer 404 for an unknown id', async () => {
    await patch('no-such-heartbeat', { name: 'x' }).expect(404);
    await remove('no-such-heartbeat').expect(404);
    await rotate('no-such-heartbeat').expect(404);
  });

  it('AC-13: each of the five routes answers 403 to a user without its key', async () => {
    const { heartbeat } = await createBeat({ name: 'nightly-backup' });

    await request(server).get(BEATS).set(withoutKeys()).expect(403);
    await create({ name: 'other', intervalSec: HOUR, graceSec: GRACE }, world.tokens.viewer).expect(403);
    await patch(heartbeat.id, { name: 'renamed' }, world.tokens.viewer).expect(403);
    await rotate(heartbeat.id, world.tokens.viewer).expect(403);
    await remove(heartbeat.id, world.tokens.viewer).expect(403);

    expect(await db.heartbeat.count()).toBe(1);
    expect((await heartbeatOf(heartbeat.id)).name).toBe('nightly-backup');
  });

  it('AC-14: the audit entry of POST has the summary created and holds no token', async () => {
    const { heartbeat, token } = await createBeat({ name: 'nightly-backup' });
    const row = await db.heartbeat.findUniqueOrThrow({ where: { id: heartbeat.id } });

    const entries = await db.auditEntry.findMany({ where: { key: AUDIT_CREATE } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: AUDIT_CREATE, resourceType: 'heartbeat', resourceId: heartbeat.id,
      projectId: null, summary: 'created', actorType: 'USER', actorId: world.ids.root,
    });
    const serialised = JSON.stringify(entries[0]);
    expect(serialised).not.toContain(token);
    expect(serialised).not.toContain(row.tokenHash);
  });

  it('AC-15: DELETE by an agent under a human policy answers 202 and the heartbeat stays', async () => {
    const { heartbeat } = await createBeat({ name: 'nightly-backup' });
    await humanAgentPolicy(AUDIT_DELETE);

    const held = await remove(heartbeat.id, agent.apiKey).expect(202);

    expect(data(held)).toMatchObject({ permissionKey: AUDIT_DELETE, projectId: null });
    expect(await db.heartbeat.count({ where: { id: heartbeat.id } })).toBe(1);
    expect(await db.auditEntry.count({ where: { key: AUDIT_DELETE } })).toBe(0);
  });

  it('names the fields an update changed in its audit entry', async () => {
    const { heartbeat } = await createBeat({ name: 'nightly-backup' });

    await patch(heartbeat.id, { name: 'renamed', intervalSec: MINUTE * 10 }).expect(200);

    const entries = await db.auditEntry.findMany({ where: { key: AUDIT_UPDATE } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      resourceType: 'heartbeat', resourceId: heartbeat.id, summary: 'fields: intervalSec, name',
    });
  });

  it('records no audit entry when the update changes nothing', async () => {
    const { heartbeat } = await createBeat({ name: 'nightly-backup' });

    const res = await patch(heartbeat.id, { name: 'nightly-backup' }).expect(200);

    expect(data<HeartbeatView>(res).dueAt).toBe((await heartbeatOf(heartbeat.id)).dueAt);
    expect(await db.auditEntry.count({ where: { key: AUDIT_UPDATE } })).toBe(0);
  });

  it('records token rotated and deleted in their audit entries, holding no token', async () => {
    const { heartbeat, token: first } = await createBeat({ name: 'nightly-backup' });

    const rotated = data<HeartbeatCreated>(await rotate(heartbeat.id).expect(201));
    await remove(heartbeat.id).expect(204);

    const rotation = await db.auditEntry.findMany({ where: { key: AUDIT_ROTATE } });
    expect(rotation).toHaveLength(1);
    expect(rotation[0]).toMatchObject({ resourceType: 'heartbeat', resourceId: heartbeat.id, summary: 'token rotated' });
    const deletion = await db.auditEntry.findMany({ where: { key: AUDIT_DELETE } });
    expect(deletion).toHaveLength(1);
    expect(deletion[0]).toMatchObject({ resourceType: 'heartbeat', resourceId: heartbeat.id, summary: 'deleted' });
    for (const entry of [...rotation, ...deletion]) {
      const serialised = JSON.stringify(entry);
      expect(serialised).not.toContain(first);
      expect(serialised).not.toContain(rotated.token);
    }
  });

  it('trims the name and refuses one that is empty or longer than 80 characters', async () => {
    const created = data<HeartbeatCreated>(await create({
      name: '  nightly-backup  ', intervalSec: HOUR, graceSec: GRACE,
    }).expect(201));
    expect(created.heartbeat.name).toBe('nightly-backup');

    await create({ name: '   ', intervalSec: HOUR, graceSec: GRACE }).expect(400);
    await create({ name: 'x'.repeat(81), intervalSec: HOUR, graceSec: GRACE }).expect(400);
  });

  it('refuses a grace period outside 60 to 604800 seconds', async () => {
    await create({ name: 'too-short-grace', intervalSec: HOUR, graceSec: 59 }).expect(400);
    await create({ name: 'too-long-grace', intervalSec: HOUR, graceSec: 604_801 }).expect(400);
  });

  it('refuses an interval longer than 366 days', async () => {
    await create({ name: 'too-long-interval', intervalSec: 31_622_401, graceSec: GRACE }).expect(400);
  });

  it('answers the list by name', async () => {
    await createBeat({ name: 'zebra' });
    await createBeat({ name: 'alpha' });
    await createBeat({ name: 'middle' });

    const body = data<HeartbeatList>(await list().expect(200));

    expect(body.heartbeats.map((beat) => beat.name)).toEqual(['alpha', 'middle', 'zebra']);
  });

  it('refuses a PATCH that sends null for a field, and stores nothing', async () => {
    const { heartbeat } = await createBeat({ name: 'nightly-backup' });

    await patch(heartbeat.id, { name: null }).expect(400);
    await patch(heartbeat.id, { intervalSec: null }).expect(400);

    const view = await heartbeatOf(heartbeat.id);
    expect(view).toMatchObject({ name: 'nightly-backup', intervalSec: HOUR });
  });

  it('refuses a POST that leaves out the interval or the grace period', async () => {
    await create({ name: 'no-interval', graceSec: GRACE }).expect(400);
    await create({ name: 'no-grace', intervalSec: HOUR }).expect(400);

    expect(await db.heartbeat.count()).toBe(0);
  });

  it('a gated PATCH that a person approves writes the change', async () => {
    const { heartbeat } = await createBeat({ name: 'nightly-backup' });
    await humanAgentPolicy(AUDIT_UPDATE);
    const agentForUpdate = await seedFleetHttpAgent(server, world.tokens.root);
    await grantKeys(db, { type: 'AGENT', id: agentForUpdate.id }, [AUDIT_UPDATE], null);
    await app.get(PermissionCache).invalidate();

    const held = data<{ id: string }>(
      await patch(heartbeat.id, { name: 'approved-rename' }, agentForUpdate.apiKey).expect(202),
    );
    await request(server).post(`/api/approvals/${held.id}/decisions`).set(asRoot())
      .send({ decision: 'approve' }).expect(200);

    expect((await heartbeatOf(heartbeat.id)).name).toBe('approved-rename');
  });
});

import { canRunDbTests } from '../../helpers/test-environment';
/**
 * US-005 (ACP probe) — the operator's re-probe request over HTTP on PG: the gated route, its audit
 * entry, the atomic consumption by the next sync, and the concurrent take. operator-actions US-007
 * adds the restart request's take beside it: its five-minute window and the clearing of an old one.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/runner-reprobe.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { enrollRunner, FleetHttpWorld, insertRunner, seedFleetHttpAgent, seedFleetHttpWorld, syncBody } from '../../helpers/fleet-fixtures';
import { asTestActor, fixtureDb } from '../../helpers/action-context';
import { grantKeys } from '../../../src/approvals/test-helpers/approval-fixtures';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { PrismaFleetJobRepository } from '../../../src/fleet/jobs/prisma-fleet-job.repository';
import type { SyncResponse } from '../../../src/fleet/common/protocol';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('runner re-probe and restart requests (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  const saved = process.env.FLEET_SYNC_WAIT_MS;

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  /** The route takes no body; `{}` keeps the JSON content type the API expects. */
  const reprobe = (id: string, token?: string) =>
    request(server).post(`/api/fleet/runners/${id}/reprobe`).set(auth(token ?? world.tokens.root)).send({});
  const sync = async () =>
    data<SyncResponse>(await request(server).post('/api/fleet/runner/sync').set(auth(runner.apiKey)).send(syncBody()).expect(200));
  const storedRequest = async () =>
    (await prisma.runner.findUniqueOrThrow({ where: { id: runner.runnerId }, select: { reprobeRequestedAt: true } })).reprobeRequestedAt;

  beforeAll(async () => {
    // No long poll: a sync answers at once, so the re-probe is delivered in this very response.
    process.env.FLEET_SYNC_WAIT_MS = '0';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'box-1');
  });
  afterAll(async () => {
    await app.close();
    if (saved === undefined) delete process.env.FLEET_SYNC_WAIT_MS;
    else process.env.FLEET_SYNC_WAIT_MS = saved;
  });

  it('AC-1: a global admin requests a re-probe and the runner row carries the same ISO time', async () => {
    const res = await reprobe(runner.runnerId).expect(200);
    const { requestedAt } = data<{ requestedAt: string }>(res);
    expect(requestedAt).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(requestedAt))).toBe(false);
    expect(new Date(requestedAt).toISOString()).toBe(requestedAt);
    expect((await storedRequest())?.toISOString()).toBe(requestedAt);
  });

  it('AC-2: an unknown runner id answers 404', async () => {
    const res = await reprobe('no-such-runner').expect(404);
    // The route's own refusal, not "no such route": the message is the fleet.runners 404 text.
    expect(JSON.stringify(res.body)).toContain('Runner not found');
  });

  it('AC-3: a user without fleet.runner.update is refused and the row stays null', async () => {
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { reprobeRequestedAt: null } });
    await reprobe(runner.runnerId, world.tokens.dev).expect(403);
    expect(await storedRequest()).toBeNull();
  });

  it('AC-4: the next sync answers reprobe: true and clears the request', async () => {
    await reprobe(runner.runnerId).expect(200);
    expect(await storedRequest()).not.toBeNull();
    expect((await sync()).reprobe).toBe(true);
    expect(await storedRequest()).toBeNull();
  });

  it('AC-5: after that one delivery the body of the next sync has no reprobe key', async () => {
    await reprobe(runner.runnerId).expect(200);
    expect((await sync()).reprobe).toBe(true);
    const next = await sync();
    expect(Object.prototype.hasOwnProperty.call(next, 'reprobe')).toBe(false);
  });

  it('AC-6: a successful request leaves exactly one fleet.runner.update audit row for the runner', async () => {
    const before = await prisma.auditEntry.count({ where: { key: 'fleet.runner.update', resourceId: runner.runnerId } });
    await reprobe(runner.runnerId).expect(200);
    const entries = await prisma.auditEntry.findMany({ where: { key: 'fleet.runner.update', resourceId: runner.runnerId } });
    expect(entries).toHaveLength(before + 1);
    expect(entries[0]).toMatchObject({
      key: 'fleet.runner.update', resourceType: 'fleet-runner', resourceId: runner.runnerId, projectId: null, summary: 'reprobe requested',
    });
    // The row the API wrote is the one the operator asked for: one request, one entry.
    expect((await storedRequest())).not.toBeNull();
  });

  it('US-005: an approval policy answers 202 and the approved request stamps the row', async () => {
    // A distinct approver is required, so the requester is an agent that holds the key globally and the
    // decider is root. This is the policy path AC-1 deliberately runs without.
    const agent = await seedFleetHttpAgent(server, world.tokens.root);
    await grantKeys(prisma, { type: 'AGENT', id: agent.id }, ['fleet.runner.update'], null);
    await app.get(PermissionCache).invalidate();
    const policy = await prisma.approvalPolicy.create({ data: {
      selector: '*|fleet.runner.update|any', projectId: null, permissionPattern: 'fleet.runner.update',
      principalType: null, mode: 'agent', updatedByType: 'SYSTEM', updatedById: 'test',
    } });
    try {
      await prisma.runner.update({ where: { id: runner.runnerId }, data: { reprobeRequestedAt: null } });
      const summary = data<{ id: string; permissionKey: string }>(await reprobe(runner.runnerId, agent.apiKey).expect(202));
      expect(summary.permissionKey).toBe('fleet.runner.update');
      // Nothing was written while the request waits.
      expect(await storedRequest()).toBeNull();

      // Approving runs the registered reprobe command: the variant the controller named is the one the
      // engine executes, so an unregistered variant would fail here.
      const decided = data<{ status: string }>(
        await request(server).post(`/api/approvals/${summary.id}/decisions`).set(auth(world.tokens.root)).send({ decision: 'approve' }).expect(200),
      );
      expect(decided.status).toBe('executed');
      expect(await storedRequest()).not.toBeNull();
    } finally {
      await prisma.approvalPolicy.delete({ where: { id: policy.id } });
    }
  });

  it('AC-13: two concurrent takes of one pending request resolve exactly one true and one false', async () => {
    // The repository writes through PrismaService, so its calls need the principal an entry point gives them.
    const jobs = asTestActor(app.get(PrismaFleetJobRepository, { strict: false }), { type: 'USER', id: world.ids.root });
    const target = await insertRunner(prisma);
    await prisma.runner.update({ where: { id: target.id }, data: { reprobeRequestedAt: new Date() } });
    expect(await jobs.hasPendingReprobe(target.id)).toBe(true);

    const results = await Promise.all([jobs.takeReprobeRequest(target.id), jobs.takeReprobeRequest(target.id)]);
    expect(results.filter((result) => result === true)).toHaveLength(1);
    expect(results.filter((result) => result === false)).toHaveLength(1);
    expect(await jobs.hasPendingReprobe(target.id)).toBe(false);
    expect(await jobs.takeReprobeRequest(target.id)).toBe(false);
  });

  /**
   * operator-actions US-007: the restart request is taken the same way the re-probe one is, with a five-minute
   * window on its age. The take clears the column either way; only a request still inside the window, and made for
   * the boot the runner runs now, is sent. A take that names the boot of its own sync (`SyncService` always does)
   * clears nothing while the row is on another boot, so an overlapping poll of a boot that is gone cannot consume a
   * request created for the boot that replaced it (review B2, re-review).
   */
  describe('operator-actions US-007: the restart request', () => {
    const now = new Date('2027-03-01T12:00:00.000Z');
    const storedRestart = async (id: string) =>
      (await prisma.runner.findUniqueOrThrow({ where: { id }, select: { restartRequestedAt: true } })).restartRequestedAt;
    /** A request stamped for a boot, as `requestOperatorRestart` writes it. */
    const stamp = (id: string, at: Date, bootId: string) =>
      prisma.runner.update({ where: { id }, data: { restartRequestedAt: at, restartRequestedBootId: bootId } });

    it('AC-3: answers true for a request 299 seconds old, clears it, and a second take answers false', async () => {
      // The repository writes through PrismaService, so its calls need the principal an entry point gives them.
      const jobs = asTestActor(app.get(PrismaFleetJobRepository, { strict: false }), { type: 'USER', id: world.ids.root });
      const target = await insertRunner(prisma);
      await stamp(target.id, new Date(now.getTime() - 299_000), 'boot-1');
      expect(await jobs.hasPendingRestart(target.id, now)).toBe(true);

      expect(await jobs.takeRestartRequest(target.id, now)).toBe(true);
      expect(await storedRestart(target.id)).toBeNull();
      // The single conditional statement cleared the column, so nothing is left for a second sync to send.
      expect(await jobs.takeRestartRequest(target.id, now)).toBe(false);
    });

    it('AC-4: answers false for a request 301 seconds old and clears it', async () => {
      const jobs = asTestActor(app.get(PrismaFleetJobRepository, { strict: false }), { type: 'USER', id: world.ids.root });
      const target = await insertRunner(prisma);
      await stamp(target.id, new Date(now.getTime() - 301_000), 'boot-1');
      // A request too old to send does not wake a waiting sync either.
      expect(await jobs.hasPendingRestart(target.id, now)).toBe(false);

      expect(await jobs.takeRestartRequest(target.id, now)).toBe(false);
      // Cleared all the same: it must not sit on the row to be sent by a later sync.
      expect(await storedRestart(target.id)).toBeNull();
    });

    it('review B2: answers false and clears a fresh request made for a boot the runner no longer runs', async () => {
      const jobs = asTestActor(app.get(PrismaFleetJobRepository, { strict: false }), { type: 'USER', id: world.ids.root });
      const target = await insertRunner(prisma);
      // The operator asked boot-1 to restart; by the time the runner synced it was already boot-2.
      await stamp(target.id, new Date(now.getTime() - 1_000), 'boot-1');
      await prisma.runner.update({ where: { id: target.id }, data: { bootId: 'boot-2' } });

      // A request for a boot that is gone wakes no poll and is not delivered: that daemon restarted already.
      expect(await jobs.hasPendingRestart(target.id, now)).toBe(false);
      expect(await jobs.takeRestartRequest(target.id, now)).toBe(false);
      expect(await storedRestart(target.id)).toBeNull();
    });

    it('review B2: delivers a fresh request made for the replacement boot', async () => {
      const jobs = asTestActor(app.get(PrismaFleetJobRepository, { strict: false }), { type: 'USER', id: world.ids.root });
      const target = await insertRunner(prisma);
      await prisma.runner.update({ where: { id: target.id }, data: { bootId: 'boot-2' } });
      await stamp(target.id, new Date(now.getTime() - 1_000), 'boot-2');

      expect(await jobs.hasPendingRestart(target.id, now)).toBe(true);
      expect(await jobs.takeRestartRequest(target.id, now)).toBe(true);
      expect(await storedRestart(target.id)).toBeNull();
    });

    it('review B2 (re-review): an overlapping poll of the boot that is gone leaves the request for the boot it names', async () => {
      const jobs = asTestActor(app.get(PrismaFleetJobRepository, { strict: false }), { type: 'USER', id: world.ids.root });
      const target = await insertRunner(prisma);
      // The runner came back on boot-2 and recorded its sync, the operator stamped the request for boot-2, and the
      // long poll that started on boot-1 is still open: it reaches its take now, with the row already on boot-2.
      await prisma.runner.update({ where: { id: target.id }, data: { bootId: 'boot-2' } });
      const requestedAt = new Date(now.getTime() - 1_000);
      await stamp(target.id, requestedAt, 'boot-2');

      // boot-1's take answers false and touches nothing: the statement filters on the calling boot.
      expect(await jobs.takeRestartRequest(target.id, now, 'boot-1')).toBe(false);
      expect(await prisma.runner.findUniqueOrThrow({
        where: { id: target.id }, select: { restartRequestedAt: true, restartRequestedBootId: true },
      })).toEqual({ restartRequestedAt: requestedAt, restartRequestedBootId: 'boot-2' });

      // So the overlapping sync of boot-2 still receives it — that is the request the operator asked for.
      expect(await jobs.takeRestartRequest(target.id, now, 'boot-2')).toBe(true);
      expect(await storedRestart(target.id)).toBeNull();
    });

    it('two concurrent takes of one fresh request resolve exactly one true and one false', async () => {
      const jobs = asTestActor(app.get(PrismaFleetJobRepository, { strict: false }), { type: 'USER', id: world.ids.root });
      const target = await insertRunner(prisma);
      await stamp(target.id, new Date(now.getTime() - 1_000), 'boot-1');

      const results = await Promise.all([
        jobs.takeRestartRequest(target.id, now),
        jobs.takeRestartRequest(target.id, now),
      ]);
      expect(results.filter((result) => result === true)).toHaveLength(1);
      expect(results.filter((result) => result === false)).toHaveLength(1);
      expect(await storedRestart(target.id)).toBeNull();
    });

    it('two concurrent takes of one leftover stop hand its jobs to exactly one of them', async () => {
      const jobs = asTestActor(app.get(PrismaFleetJobRepository, { strict: false }), { type: 'USER', id: world.ids.root });
      const target = await insertRunner(prisma);
      await prisma.runner.update({
        where: { id: target.id }, data: { leftoverStopJobIds: ['job-1', 'job-2'], leftoverStopRequestedAt: now },
      });

      const results = await Promise.all([jobs.takeLeftoverStops(target.id, now), jobs.takeLeftoverStops(target.id, now)]);

      expect(results.sort((a, b) => a.length - b.length)).toEqual([[], ['job-1', 'job-2']]);
      expect(await prisma.runner.findUniqueOrThrow({ where: { id: target.id } }))
        .toMatchObject({ leftoverStopJobIds: [], leftoverStopRequestedAt: null });
    });
  });
});

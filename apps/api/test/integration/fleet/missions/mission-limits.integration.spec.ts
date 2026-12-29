import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { ApprovalAskService } from '../../../../src/approvals/approval-ask.service';
import { PrismaClient } from '../../../../src/generated/prisma/client';
import { MISSION_REPOSITORY, type IMissionRepository } from '../../../../src/fleet/missions/domain/mission.domain';
import { grantKeys } from '../../../../src/approvals/test-helpers/approval-fixtures';
import { PermissionCache } from '../../../../src/permissions/permission-cache';
import { fixtureDb } from '../../../helpers/action-context';
import { apiSentence } from '../../../helpers/api-sentence';
import { seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface Limits { costCapUsd: string; maxPhases: number; model: string; reviewModel: string | null }
interface Mission {
  id: string; state: string; costCapUsd: string; maxPhases: number; model: string; reviewModel: string | null;
}
interface Change {
  id: string; before: Limits; after: Limits; askedBy: { type: string; id: string };
  approvalRequestId: string | null; approvedById: string | null; outcome: string | null;
  createdAt: string; settledAt: string | null;
}
interface LimitsResult { mission: Mission; change: Change }

describeIntegration('project mission limits routes (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const base = '/api/projects/web/fleet/missions';
  const mission = (missionId: string, token: string, body: object) =>
    request(server()).post(`${base}/${missionId}/limits`).set(auth(token)).send(body);
  const changes = (missionId: string) => app.get<IMissionRepository>(MISSION_REPOSITORY).changes(missionId);

  /** A RUNNING mission of the project, as the engine leaves one after its start was approved. */
  const seedMission = async (over: object = {}) => db.fleetMission.create({
    data: {
      projectId: world.projectId, repoId: world.repoId, name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md',
      model: 'provider/model', reviewModel: 'provider/reviewer', costCapUsd: 5, maxPhases: 50,
      protectedPaths: ['.github/**'], createdByType: 'USER', createdById: world.ids.dev, state: 'RUNNING', ...over,
    },
  });
  const limitsOf = async (missionId: string) => db.fleetMission.findUniqueOrThrow({ where: { id: missionId } });
  const asksOf = (missionId: string) =>
    db.approvalRequest.findMany({ where: { permissionKey: 'fleet.mission.extend' }, orderBy: { createdAt: 'asc' } })
      .then((rows) => rows.filter((row) => (row.input as { missionId?: string }).missionId === missionId));
  const reject = (requestId: string) => request(server())
    .post(`/api/approvals/${requestId}/decisions`).set(auth(world.tokens.root)).send({ decision: 'reject' }).expect(200);
  const approve = (requestId: string, token = world.tokens.root) => request(server())
    .post(`/api/approvals/${requestId}/decisions`).set(auth(token)).send({ decision: 'approve' });
  const actionsOf = async (missionId: string) =>
    (await db.fleetActivity.findMany({
      where: { entityType: 'mission', entityId: missionId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })).map((row) => row.action);

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    // The outsider holds one unrelated key on the project: a member with no mission key.
    await grantKeys(db, { type: 'USER', id: world.ids.outsider }, ['ticket.read'], world.projectId);
    await app.get(PermissionCache).invalidate();
  }, 120_000);
  afterAll(async () => { await app?.close(); });
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    resetThrottle(app);
    await db.fleetJob.deleteMany();
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.fleetMission.deleteMany();
    await db.fleetActivity.deleteMany({ where: { entityType: 'mission' } });
    await db.auditEntry.deleteMany({ where: { resourceType: 'mission' } });
  });

  it('AC-1: applies a lower budget at once and opens no approval request', async () => {
    const seeded = await seedMission();

    const result = data<LimitsResult>(await mission(seeded.id, world.tokens.dev, { costCapUsd: 2 }).expect(200));

    expect(result.mission.costCapUsd).toBe('2.0000');
    expect(result.change.outcome).toBe('applied');
    expect(result.change).toMatchObject({
      before: { costCapUsd: '5.0000', maxPhases: 50, model: 'provider/model', reviewModel: 'provider/reviewer' },
      after: { costCapUsd: '2.0000', maxPhases: 50, model: 'provider/model', reviewModel: 'provider/reviewer' },
      askedBy: { type: 'USER', id: world.ids.dev }, approvalRequestId: null, approvedById: null,
    });
    expect(result.change.settledAt).not.toBeNull();
    expect(await db.approvalRequest.count()).toBe(0);
    expect((await limitsOf(seeded.id)).costCapUsd.toFixed(4)).toBe('2.0000');
  });

  it('AC-2: a higher budget answers the old value and waits on a human request', async () => {
    const seeded = await seedMission();

    const result = data<LimitsResult>(await mission(seeded.id, world.tokens.dev, { costCapUsd: 20 }).expect(200));

    expect(result.mission.costCapUsd).toBe('5.0000');
    expect(result.change).toMatchObject({ outcome: null, settledAt: null, approvedById: null });
    expect(result.change.approvalRequestId).toBeTruthy();
    expect(await db.approvalRequest.findUniqueOrThrow({ where: { id: result.change.approvalRequestId as string } }))
      .toMatchObject({ permissionKey: 'fleet.mission.extend', requiredMode: 'human', status: 'pending' });
    expect((await limitsOf(seeded.id)).costCapUsd.toFixed(4)).toBe('5.0000');
    expect(await changes(seeded.id)).toMatchObject([{ id: result.change.id, outcome: null }]);
  });

  it('AC-3: the input of the request holds both sets of values, the mission, its repository and the spend', async () => {
    const seeded = await seedMission({ costCapUsd: 5, maxPhases: 50, spentUsd: 1 });
    await db.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'refs/heads/trunk', command: 'PHASE', feature: 'mission-demo',
      profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, missionId: seeded.id, costSpentUsd: 1.25,
    } });

    const result = data<LimitsResult>(
      await mission(seeded.id, world.tokens.dev, { costCapUsd: 20, maxPhases: 60 }).expect(200),
    );

    const ask = await db.approvalRequest.findUniqueOrThrow({ where: { id: result.change.approvalRequestId as string } });
    expect(ask.input).toEqual({
      missionId: seeded.id, changeId: result.change.id, mission: 'demo', repository: 'acme/app', spentUsd: '1.2500',
      before: { costCapUsd: '5.0000', maxPhases: 50, model: 'provider/model', reviewModel: 'provider/reviewer' },
      after: { costCapUsd: '20.0000', maxPhases: 60, model: 'provider/model', reviewModel: 'provider/reviewer' },
    });
    expect(ask).toMatchObject({ actorType: 'SYSTEM', actorId: 'mission-change', onBehalfOfId: world.ids.dev });
  });

  it('AC-4: a second raise while the first waits answers 409 fleet.missions.changeOpen', async () => {
    const seeded = await seedMission();
    await mission(seeded.id, world.tokens.dev, { costCapUsd: 20 }).expect(200);

    const refused = await mission(seeded.id, world.tokens.dev, { costCapUsd: 30 }).expect(409);

    expect(refused.body.message).toBe(apiSentence('fleet', ['missions', 'changeOpen', '409']));
    expect(await asksOf(seeded.id)).toHaveLength(1);
  });

  it('AC-5: after the waiting request is rejected a raise is accepted and the first change reads not_approved', async () => {
    const seeded = await seedMission();
    const first = data<LimitsResult>(await mission(seeded.id, world.tokens.dev, { costCapUsd: 20 }).expect(200));
    await reject(first.change.approvalRequestId as string);

    const second = data<LimitsResult>(await mission(seeded.id, world.tokens.dev, { costCapUsd: 30 }).expect(200));

    expect(second.change).toMatchObject({ outcome: null });
    expect(second.change.approvalRequestId).not.toBe(first.change.approvalRequestId);
    const history = await changes(seeded.id);
    expect(history.map((change) => ({ id: change.id, outcome: change.outcome })))
      .toEqual([{ id: second.change.id, outcome: null }, { id: first.change.id, outcome: 'not_approved' }]);
  });

  it('AC-6: a lower limit while a raise waits is applied and supersedes the waiting change', async () => {
    const seeded = await seedMission();
    const waiting = data<LimitsResult>(await mission(seeded.id, world.tokens.dev, { costCapUsd: 20 }).expect(200));

    const lowered = data<LimitsResult>(await mission(seeded.id, world.tokens.dev, { costCapUsd: 2 }).expect(200));

    expect(lowered.mission.costCapUsd).toBe('2.0000');
    expect(lowered.change.outcome).toBe('applied');
    expect((await changes(seeded.id)).find((change) => change.id === waiting.change.id))
      .toMatchObject({ outcome: 'superseded', settledAt: expect.any(Date) as unknown });
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: waiting.change.approvalRequestId as string } })).status)
      .toBe('cancelled');
    expect(await changes(seeded.id)).toHaveLength(2);
  });

  it('AC-7: a budget below what the mission jobs have cost answers 409 fleet.missions.capBelowSpent', async () => {
    const seeded = await seedMission({ costCapUsd: 10 });
    await db.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'refs/heads/trunk', command: 'PHASE', feature: 'mission-demo',
      profiles: [], maxCostUsd: 10, selectorLabels: [], requestedById: world.ids.dev, missionId: seeded.id, costSpentUsd: 3,
    } });

    const refused = await mission(seeded.id, world.tokens.dev, { costCapUsd: 2.5 }).expect(409);

    expect(refused.body.message).toBe(apiSentence('fleet', ['missions', 'capBelowSpent', '409']));
    expect((await limitsOf(seeded.id)).costCapUsd.toFixed(4)).toBe('10.0000');
    expect(await db.fleetMissionChange.count()).toBe(0);
  });

  it('AC-8: fewer phases than the phase that is running answers 409 fleet.missions.phasesBelowDone', async () => {
    const seeded = await seedMission({ maxPhases: 10 });
    await db.fleetMissionPhase.create({ data: { missionId: seeded.id, number: 3, attempt: 1, unverified: [] } });

    const refused = await mission(seeded.id, world.tokens.dev, { maxPhases: 2 }).expect(409);

    expect(refused.body.message).toBe(apiSentence('fleet', ['missions', 'phasesBelowDone', '409']));
    expect((await limitsOf(seeded.id)).maxPhases).toBe(10);
    expect(await db.fleetMissionChange.count()).toBe(0);
  });

  it('AC-9: a change of a PENDING mission and of a STOPPED one answers 409 fleet.missions.state', async () => {
    const pending = await seedMission({ state: 'PENDING' });
    const stopped = await seedMission({ name: 'stopped', state: 'STOPPED' });

    for (const seeded of [pending, stopped]) {
      const refused = await mission(seeded.id, world.tokens.dev, { costCapUsd: 2 }).expect(409);
      expect(refused.body.message).toBe(apiSentence('fleet', ['missions', 'state', '409'])
        .replace('{state}', seeded.state));
      expect((await limitsOf(seeded.id)).costCapUsd.toFixed(4)).toBe('5.0000');
    }
    expect(await db.fleetMissionChange.count()).toBe(0);
  });

  it('AC-10: a member without fleet.mission.steer gets 403 and a foreign mission id answers 404', async () => {
    const seeded = await seedMission();
    const foreign = await seedMission({ projectId: world.opsProjectId, repoId: world.foreignRepoId, name: 'ops-demo' });

    await mission(seeded.id, world.tokens.viewer, { costCapUsd: 2 }).expect(403);
    await mission(seeded.id, world.tokens.outsider, { costCapUsd: 2 }).expect(403);
    const missing = await mission(foreign.id, world.tokens.dev, { costCapUsd: 2 }).expect(404);
    expect(missing.body.message).toBe(apiSentence('fleet', ['missions', 'notFound', '404']));
    expect(await db.fleetMissionChange.count()).toBe(0);
    expect((await limitsOf(foreign.id)).costCapUsd.toFixed(4)).toBe('5.0000');
  });

  it('AC-11: two raises sent at the same moment leave one waiting change and one pending request', async () => {
    const seeded = await seedMission();

    const answers = await Promise.all([
      mission(seeded.id, world.tokens.dev, { costCapUsd: 20 }),
      mission(seeded.id, world.tokens.dev, { costCapUsd: 21 }),
    ]);

    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(await db.fleetMissionChange.count({ where: { missionId: seeded.id, outcome: null } })).toBe(1);
    expect(await db.fleetMissionChange.count({ where: { missionId: seeded.id } })).toBe(1);
    expect((await asksOf(seeded.id)).filter((ask) => ask.status === 'pending')).toHaveLength(1);
    expect((await limitsOf(seeded.id)).costCapUsd.toFixed(4)).toBe('5.0000');
  });

  it('AC-12: a request that cannot be opened stores no change and leaves the mission as it was', async () => {
    const seeded = await seedMission();
    vi.spyOn(app.get(ApprovalAskService), 'open').mockRejectedValueOnce(new Error('the ask could not be opened'));

    await mission(seeded.id, world.tokens.dev, { costCapUsd: 20 }).expect(500);

    expect(await db.fleetMissionChange.count()).toBe(0);
    expect(await db.approvalRequest.count()).toBe(0);
    expect((await limitsOf(seeded.id)).costCapUsd.toFixed(4)).toBe('5.0000');
  });

  it('US-004 AC-1/10: approving a raise persists limits, settlement, approver, audit and activity', async () => {
    const seeded = await seedMission();
    const requested = data<LimitsResult>(await mission(seeded.id, world.tokens.dev, { costCapUsd: 20 }).expect(200));

    await approve(requested.change.approvalRequestId as string).expect(200);

    const stored = await limitsOf(seeded.id);
    const change = (await changes(seeded.id))[0];
    const ask = await db.approvalRequest.findUniqueOrThrow({ where: { id: requested.change.approvalRequestId as string } });
    expect(stored.costCapUsd.toFixed(4)).toBe('20.0000');
    expect(change).toMatchObject({ outcome: 'applied', approvedById: world.ids.root, settledAt: expect.any(Date) });
    expect(ask).toMatchObject({ status: 'executed', result: { applied: true, outcome: 'applied' } });
    expect(await db.auditEntry.findFirst({ where: { resourceType: 'mission', resourceId: seeded.id, key: 'fleet.mission.extend' } }))
      .not.toBeNull();
    expect(await db.fleetActivity.findFirst({ where: { entityId: seeded.id, action: 'mission.limits_changed', actorId: world.ids.root } }))
      .not.toBeNull();
  });

  it('US-004 AC-2: approval leaves a budget-paused mission paused and it can resume', async () => {
    const seeded = await seedMission({ state: 'PAUSED', stopReason: 'budget' });
    const requested = data<LimitsResult>(await mission(seeded.id, world.tokens.dev, { costCapUsd: 20 }).expect(200));

    await approve(requested.change.approvalRequestId as string).expect(200);
    expect((await limitsOf(seeded.id)).state).toBe('PAUSED');
    await request(server()).post(`${base}/${seeded.id}/resume`).set(auth(world.tokens.dev)).send({}).expect(200);
    expect((await limitsOf(seeded.id)).state).toBe('RUNNING');
  });

  it('US-004 AC-3: an agent cannot decide the human-only request or change mission limits', async () => {
    const seeded = await seedMission();
    const requested = data<LimitsResult>(await mission(seeded.id, world.tokens.dev, { costCapUsd: 20 }).expect(200));
    const agent = await seedFleetHttpAgent(server(), world.tokens.root);
    await grantKeys(db, { type: 'AGENT', id: agent.id }, [
      'fleet.mission.extend', 'approval.decide@fleet.mission.extend', 'project.read',
    ], world.projectId);
    await app.get(PermissionCache).invalidate();

    await approve(requested.change.approvalRequestId as string, agent.apiKey).expect(403);
    expect((await limitsOf(seeded.id)).costCapUsd.toFixed(4)).toBe('5.0000');
    expect((await changes(seeded.id))[0]).toMatchObject({ outcome: null, approvedById: null });
  });

  it('US-004 AC-9: a late approval executes with mission_ended and settles the change without applying it', async () => {
    const seeded = await seedMission();
    const requested = data<LimitsResult>(await mission(seeded.id, world.tokens.dev, { costCapUsd: 20 }).expect(200));
    await db.fleetMission.update({ where: { id: seeded.id }, data: { state: 'STOPPED', stopReason: 'stopped_by_person' } });

    await approve(requested.change.approvalRequestId as string).expect(200);

    expect(await db.approvalRequest.findUniqueOrThrow({ where: { id: requested.change.approvalRequestId as string } }))
      .toMatchObject({ status: 'executed', result: { applied: false, outcome: 'mission_ended' } });
    expect((await limitsOf(seeded.id)).costCapUsd.toFixed(4)).toBe('5.0000');
    expect((await changes(seeded.id))[0]).toMatchObject({ outcome: 'mission_ended', approvedById: world.ids.root });
  });

  it('US-004 AC-11: mission detail maps all changes newest first', async () => {
    const seeded = await seedMission();
    const first = data<LimitsResult>(await mission(seeded.id, world.tokens.dev, { costCapUsd: 20 }).expect(200));
    await reject(first.change.approvalRequestId as string);
    const second = data<LimitsResult>(await mission(seeded.id, world.tokens.dev, { model: 'provider/other' }).expect(200));
    await approve(second.change.approvalRequestId as string).expect(200);

    const detail = data<{ changes: Change[] }>(await request(server()).get(`${base}/${seeded.id}`)
      .set(auth(world.tokens.dev)).expect(200));
    expect(detail.changes.map(({ id }) => id)).toEqual([second.change.id, first.change.id]);
    expect(detail.changes[0]).toMatchObject({
      before: { model: 'provider/model' }, after: { model: 'provider/other' },
      askedBy: { type: 'USER', id: world.ids.dev }, approvedById: world.ids.root, outcome: 'applied',
    });
  });

  it('AC-13: each accepted change writes its activity and an audit entry under fleet.mission.steer', async () => {
    const seeded = await seedMission();

    await mission(seeded.id, world.tokens.dev, { costCapUsd: 2 }).expect(200);
    const waiting = data<LimitsResult>(await mission(seeded.id, world.tokens.dev, { costCapUsd: 20 }).expect(200));
    await reject(waiting.change.approvalRequestId as string);

    expect(await actionsOf(seeded.id)).toEqual(['mission.limits_changed', 'mission.limits_asked']);
    expect((await db.auditEntry.findMany({ where: { resourceType: 'mission', resourceId: seeded.id } }))
      .map((row) => row.key)).toEqual(['fleet.mission.steer', 'fleet.mission.steer']);
  });
});

import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../../src/generated/prisma/client';
import type { AssignPayload, SyncRequest, SyncResponse } from '../../../../src/fleet/common/protocol';
import type { PhaseJobResult } from '../../../../src/fleet/common/phase-jobs';
import { GitHubAppClient } from '../../../../src/fleet/git-broker/github-app-client';
import { MissionTicker } from '../../../../src/fleet/missions/mission.ticker';
import { parseMissionNoticePayload } from '../../../../src/notifications/fleet/fleet-notification-events';
import { fixtureDb } from '../../../helpers/action-context';
import { enrollRunner, FLEET_CAPS, FleetHttpWorld, seedFleetHttpWorld, syncBody } from '../../../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface Mission { id: string; approvalRequestId: string }

const output = (report: object) => `Work done.\n\`\`\`json\n${JSON.stringify({ questions: [], unverified: [], ...report })}\n\`\`\`\n`;
const judged = (over: Partial<PhaseJobResult>): PhaseJobResult => ({
  outcome: 'green', gates: [{ name: 'test', status: 'passed' }], violations: [], progressed: true,
  output: output({ status: 'done', summary: 'a step' }), ...over,
});

describeIntegration('mission engine (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const base = '/api/projects/web/fleet/missions';
  const tick = (at = new Date()) => app.get(MissionTicker).tick(at);
  const sync = async (over: Partial<SyncRequest> = {}) => data<SyncResponse>(await request(server())
    .post('/api/fleet/runner/sync').set(auth(runner.apiKey)).send(syncBody(over)).expect(200));
  const create = async (name = 'demo', costCapUsd = 5) => {
    const mission = data<Mission>(await request(server()).post(base).set(auth(world.tokens.dev))
      .send({
        repoId: world.repoId, name, planPath: 'docs/plan.md', model: 'deepseek/model', reviewModel: 'deepseek/reviewer',
        costCapUsd,
      }).expect(201));
    // These cases expect a mission that completes without a checkpoint, as one created before checkpoints does.
    await db.fleetMission.update({ where: { id: mission.id }, data: { reviewModel: null } });
    return mission;
  };
  const running = async (name = 'demo', costCapUsd = 5) => {
    const mission = await create(name, costCapUsd);
    await request(server()).post(`/api/approvals/${mission.approvalRequestId}/decisions`).set(auth(world.tokens.root))
      .send({ decision: 'approve' }).expect(200);
    return mission;
  };
  const missionRow = (id: string) => db.fleetMission.findUniqueOrThrow({ where: { id } });
  const jobsOf = (missionId: string) => db.fleetJob.findMany({ where: { missionId }, orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }] });
  const phasesOf = (missionId: string) => db.fleetMissionPhase.findMany({ where: { missionId }, orderBy: [{ number: 'asc' }, { attempt: 'asc' }] });

  /** The fake runner: takes the assigned phase job and ends it. */
  async function runPhase(end: { to: 'COMPLETED' | 'FAILED'; reason?: string; result?: PhaseJobResult; cost?: string }) {
    const assign = (await sync({ freeSlots: 1 })).commands.find((command) => command.type === 'ASSIGN');
    if (!assign?.jobId) throw new Error('the runner got no ASSIGN');
    const { jobId, commandId, leaseEpoch } = assign;
    const snapshot = {
      ...(end.result ? { phaseResult: end.result as never } : {}), ...(end.cost ? { costSpentUsd: end.cost } : {}),
    };
    await sync({
      commandAcks: [{ commandId, leaseEpoch, result: 'ok' }],
      jobs: [{ jobId, leaseEpoch, events: [
        { seq: 1, type: 'state', payload: { to: 'RUNNING' } },
        { seq: 2, type: 'snapshot', payload: snapshot },
        { seq: 3, type: 'state', payload: { to: 'UPLOADING' } },
        { seq: 4, type: 'state', payload: { to: end.to, ...(end.reason ? { reason: end.reason } : {}) } },
      ] }],
    });
    return { jobId, task: (assign.payload as AssignPayload).phase?.task ?? '' };
  }

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    runner = await enrollRunner(server(), world.tokens.root, 'engine-runner', { capabilities: { ...FLEET_CAPS, missions: true } });
  }, 120_000);
  afterAll(async () => { await app?.close(); });
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    resetThrottle(app);
    const github = app.get(GitHubAppClient);
    vi.spyOn(github, 'mintReadOnlyToken').mockImplementation(async () => ({ token: 'read-only', expiresAt: new Date() }));
    vi.spyOn(github, 'getFile').mockImplementation(async () => ({ sha: 'a'.repeat(40), size: 4, content: Buffer.from('plan') }));
    vi.spyOn(github, 'findBranchHead').mockImplementation(async () => null);
    await db.fleetCommand.deleteMany();
    await db.fleetMission.deleteMany();
    await db.fleetJob.deleteMany();
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.outboxEvent.deleteMany();
  });

  it('runs a mission of three phases to its end, with the right cost and items', async () => {
    const mission = await running();

    await tick();
    const first = await runPhase({
      to: 'COMPLETED', cost: '1.25',
      result: judged({ output: output({ status: 'done', summary: 'the base', questions: ['Which port?'] }) }),
    });
    expect(first.task).toContain('This is phase 1 of mission "demo".');
    const question = await (async () => { await tick(); return db.fleetMissionItem.findFirstOrThrow({ where: { missionId: mission.id } }); })();
    expect(question).toMatchObject({ kind: 'question', text: 'Which port?', deliveredPhase: null });

    // Phase 2 is already dispatched, so the answer waits for phase 3.
    await request(server()).post(`${base}/${mission.id}/items/${question.id}/answer`).set(auth(world.tokens.dev))
      .send({ answer: '8080' }).expect(200);
    const second = await runPhase({
      to: 'COMPLETED', cost: '0.5', result: judged({ outcome: 'red', gates: [{ name: 'test', status: 'failed' }] }),
    });
    expect(second.task).not.toContain('8080');

    await tick();
    const third = await runPhase({
      to: 'COMPLETED', cost: '0.75', result: judged({ output: output({ status: 'plan_complete', summary: 'all built' }) }),
    });
    expect(third.task).toContain('The gates are red:\n    > test\nYour only task is to make them green.\n');
    expect(third.task).toContain('- Which port? ->\n    > 8080\n');
    await tick();
    await tick();

    expect(await missionRow(mission.id)).toMatchObject({ state: 'COMPLETED', stopReason: 'plan_complete' });
    expect((await missionRow(mission.id)).spentUsd.toFixed(4)).toBe('2.5000');
    const phases = await phasesOf(mission.id);
    expect(phases.map((p) => [p.number, p.attempt, p.outcome, p.status])).toEqual([
      [1, 1, 'green', 'done'], [2, 1, 'red', 'done'], [3, 1, 'green', 'plan_complete'],
    ]);
    expect(phases.map((p) => p.jobId)).toEqual([first.jobId, second.jobId, third.jobId]);
    expect(await db.fleetMissionItem.findMany({ where: { missionId: mission.id } }))
      .toEqual([expect.objectContaining({ kind: 'question', answer: '8080', deliveredPhase: 3 })]);
    const jobs = await jobsOf(mission.id);
    expect(jobs.map((job) => [job.command, job.maxCostUsd.toFixed(4)])).toEqual([['PHASE', '5.0000'], ['PHASE', '3.7500'], ['PHASE', '3.2500']]);
    expect(await db.outboxEvent.count({ where: { type: 'fleet_job_outcome' } })).toBe(0);
    expect((await db.auditEntry.findMany({ where: { resourceId: mission.id, key: 'system.mission.advance' } })).length).toBeGreaterThan(3);
  });

  it('two processes ticking at once claim and dispatch a phase once', async () => {
    const mission = await running();
    await Promise.all([tick(), tick()]);
    expect(await phasesOf(mission.id)).toHaveLength(1);
    const jobs = await jobsOf(mission.id);
    expect(jobs).toHaveLength(1);
    expect((await phasesOf(mission.id))[0].jobId).toBe(jobs[0].id);
    expect((await missionRow(mission.id)).state).toBe('RUNNING');
  });

  it('dispatches a phase whose claim was left behind, once and only when it is old', async () => {
    const mission = await running();
    await db.fleetMissionPhase.create({ data: { missionId: mission.id, number: 1, attempt: 1, unverified: [] } });
    await tick();
    expect(await jobsOf(mission.id)).toHaveLength(0);
    await tick(new Date(Date.now() + 61_000));
    await tick(new Date(Date.now() + 120_000));
    expect(await jobsOf(mission.id)).toHaveLength(1);
    expect((await phasesOf(mission.id))[0].jobId).not.toBeNull();
  });

  it('stops with gates_unavailable on the reason the runner reports', async () => {
    const mission = await running();
    await tick();
    await runPhase({
      to: 'FAILED', reason: 'gates unavailable: nax exit 1', cost: '0.4', result: judged({ outcome: 'red', gatesUnavailable: true }),
    });
    await tick();
    await tick();
    expect(await missionRow(mission.id))
      .toMatchObject({ state: 'STOPPED', stopReason: 'gates_unavailable', stopDetail: 'gates unavailable: nax exit 1' });
    expect(await jobsOf(mission.id)).toHaveLength(1);
  });

  it('pauses when a person cancels the phase job, and resuming retries the phase', async () => {
    const mission = await running();
    await tick();
    const [job] = await jobsOf(mission.id);
    await request(server()).post(`/api/projects/web/fleet/jobs/${job.id}/cancel`).set(auth(world.tokens.dev)).expect((res) => {
      if (res.status >= 300) throw new Error(`cancel failed with ${res.status}`);
    });
    // The assigned job was never acked, so the server ends it at once.
    expect((await db.fleetJob.findUniqueOrThrow({ where: { id: job.id } })).state).toBe('CANCELLED');
    await tick();
    await tick();
    expect((await missionRow(mission.id)).state).toBe('PAUSED');
    expect((await phasesOf(mission.id)).map((p) => p.outcome)).toEqual(['failed']);

    await request(server()).post(`${base}/${mission.id}/resume`).set(auth(world.tokens.dev)).expect(200);
    await tick();
    expect((await phasesOf(mission.id)).map((p) => [p.number, p.attempt])).toEqual([[1, 1], [1, 2]]);
  });

  it('pauses for an answer, takes it while paused, and goes on with it after a resume', async () => {
    const mission = await running();
    await tick();
    await runPhase({ to: 'COMPLETED', result: judged({ output: output({ status: 'blocked', summary: 'stuck', questions: ['Which port?'] }) }) });
    await tick();
    await tick();
    expect(await missionRow(mission.id)).toMatchObject({ state: 'PAUSED', stopReason: 'waiting_for_answers' });
    expect(await jobsOf(mission.id)).toHaveLength(1);

    const item = await db.fleetMissionItem.findFirstOrThrow({ where: { missionId: mission.id } });
    await request(server()).post(`${base}/${mission.id}/items/${item.id}/answer`).set(auth(world.tokens.dev))
      .send({ answer: '8080' }).expect(200);
    await tick();
    expect((await missionRow(mission.id)).state).toBe('PAUSED');
    await request(server()).post(`${base}/${mission.id}/resume`).set(auth(world.tokens.dev)).expect(200);
    expect(await missionRow(mission.id)).toMatchObject({ state: 'RUNNING', stopReason: null });
    await tick();
    const second = await runPhase({ to: 'COMPLETED', result: judged({}) });
    expect(second.task).toContain('- Which port? ->\n    > 8080\n');
  });

  it('settles the phase of a mission a person stopped', async () => {
    const mission = await running();
    await tick();
    await request(server()).post(`${base}/${mission.id}/stop`).set(auth(world.tokens.dev)).expect(200);
    await tick();
    expect((await phasesOf(mission.id)).map((p) => p.outcome)).toEqual(['failed']);
    expect((await missionRow(mission.id))).toMatchObject({ state: 'STOPPED', stopReason: 'stopped_by_person' });
  });

  it.each(['PAUSED', 'STOPPED'])('judges the unrecorded job of a %s mission', async (state) => {
    const mission = await running();
    await tick();
    await runPhase({ to: 'COMPLETED', cost: '0.3', result: judged({}) });
    await db.fleetMissionPhase.updateMany({ where: { missionId: mission.id }, data: { jobId: null } });
    await db.fleetMission.update({ where: { id: mission.id }, data: { state } });
    await tick();
    const [job] = await jobsOf(mission.id);
    expect(await phasesOf(mission.id)).toEqual([expect.objectContaining({ jobId: job.id, outcome: 'green' })]);
    expect((await missionRow(mission.id)).spentUsd.toFixed(4)).toBe('0.3000');
  });

  it('counts a cost corrected after its phase was judged', async () => {
    const mission = await running();
    await tick();
    const { jobId } = await runPhase({ to: 'COMPLETED', cost: '0.3', result: judged({}) });
    await tick();
    await db.fleetJob.update({ where: { id: jobId }, data: { costSpentUsd: '0.9' } });
    await tick();
    expect((await missionRow(mission.id)).spentUsd.toFixed(4)).toBe('0.9000');
  });

  it('cancels a live job that a stopped mission left behind', async () => {
    const mission = await running();
    await tick();
    // As a process that died between its dispatch and its record leaves it.
    await db.fleetMissionPhase.updateMany({ where: { missionId: mission.id }, data: { jobId: null } });
    await db.fleetMission.update({ where: { id: mission.id }, data: { state: 'STOPPED', stopReason: 'stopped_by_person' } });
    await tick();
    const [job] = await jobsOf(mission.id);
    expect(job).toMatchObject({ state: 'CANCELLED', cancelReason: 'mission stopped', cancelRequestedById: null });
    expect((await phasesOf(mission.id))[0].jobId).toBe(job.id);
  });

  it('stops a mission whose creator is disabled', async () => {
    const mission = await running();
    await db.user.update({ where: { id: world.ids.dev }, data: { disabled: true } });
    try {
      await tick();
      expect(await missionRow(mission.id))
        .toMatchObject({ state: 'STOPPED', stopReason: 'creator_lost_access', stopDetail: 'mission creator lost access' });
      expect(await jobsOf(mission.id)).toHaveLength(0);
    } finally {
      await db.user.update({ where: { id: world.ids.dev }, data: { disabled: false } });
    }
  });

  it.each(['expired', 'cancelled', 'purged'])('frees the repository of a pending mission whose request is %s', async (how) => {
    const mission = await create();
    await tick();
    expect((await missionRow(mission.id)).state).toBe('PENDING');
    if (how === 'purged') await db.approvalRequest.delete({ where: { id: mission.approvalRequestId } });
    else await db.approvalRequest.update({ where: { id: mission.approvalRequestId }, data: { status: how } });
    await tick();
    expect(await missionRow(mission.id)).toMatchObject({ state: 'STOPPED', stopReason: 'approval_rejected' });
    await create('second');
  });

  it('AC-14: leaves one budget notice and its audit entry when the spend of a running phase passes 80% of the cap', async () => {
    const mission = await running('demo', 3);
    await tick();
    const [job] = await jobsOf(mission.id);
    await db.fleetJob.update({ where: { id: job.id }, data: { costSpentUsd: '1.0000' } });
    await tick();
    expect(await db.outboxEvent.count({ where: { type: 'fleet_mission_notice' } })).toBe(0);

    // The job is still running: only what it has cost so far has come in.
    await db.fleetJob.update({ where: { id: job.id }, data: { costSpentUsd: '2.4000' } });
    await tick();

    const events = await db.outboxEvent.findMany({ where: { type: 'fleet_mission_notice' } });
    expect(events).toHaveLength(1);
    expect(parseMissionNoticePayload(JSON.parse(events[0].payload))).toMatchObject({
      noticeId: `${mission.id}:budget`, missionId: mission.id, projectId: world.projectId, mission: 'demo',
      creatorType: 'USER', creatorId: world.ids.dev,
      notice: { kind: 'budget', spentUsd: '2.4000', costCapUsd: '3.0000' },
    });
    expect(events[0]).toMatchObject({ eventId: `${mission.id}:budget`, projectId: world.projectId });
    expect(await db.auditEntry.findMany({
      where: { resourceId: mission.id, summary: 'mission reached 80% of its budget' },
    })).toHaveLength(1);
    // The phase is still open: the job it dispatched has not ended.
    expect((await phasesOf(mission.id)).map((phase) => phase.outcome)).toEqual([null]);
  });

  it('AC-15: leaves no fleet_mission_notice for a mission a person stops through the route', async () => {
    const mission = await running();
    await tick();
    await request(server()).post(`${base}/${mission.id}/stop`).set(auth(world.tokens.dev)).expect(200);
    await tick();
    await tick();
    expect(await missionRow(mission.id)).toMatchObject({ state: 'STOPPED', stopReason: 'stopped_by_person' });
    expect(await db.outboxEvent.count({ where: { type: 'fleet_mission_notice' } })).toBe(0);
  });
});

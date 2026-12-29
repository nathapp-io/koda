import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../../src/generated/prisma/client';
import { GitHubAppClient } from '../../../../src/fleet/git-broker/github-app-client';
import { MissionCheckpointCommentSubscriber } from '../../../../src/fleet/missions/mission-checkpoint-comment.subscriber';
import { FLEET_MISSION_CHECKPOINT } from '../../../../src/fleet/missions/mission-checkpoint-event';
import { MissionTicker } from '../../../../src/fleet/missions/mission.ticker';
import { buildReviewTask } from '../../../../src/fleet/missions/review-task';
import type { GateChange } from '../../../../src/fleet/missions/domain/mission.domain';
import { FanOutPublisher } from '../../../../src/outbox/fan-out-publisher';
import { fixtureDb } from '../../../helpers/action-context';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

const HEAD = 'b'.repeat(40);
const BASE = 'a'.repeat(40);
const CHANGES = [{ id: 'C1', kind: 'deleted_test', path: 'src/a.spec.ts' }];
const completed = (output: string) => ({
  status: 'completed', output, truncated: false, deniedAsks: [], deniedAsksTruncated: false,
});
const verdictOutput = (over: object = {}) =>
  `Reviewed.\n\`\`\`json\n${JSON.stringify({ rulings: [{ id: 'C1', verdict: 'justified' }], findings: [], ...over })}\n\`\`\``;

describeIntegration('mission review (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const base = '/api/projects/web/fleet/missions';
  const tick = (at = new Date()) => app.get(MissionTicker).tick(at);

  /** An approved, running mission with one prepared checkpoint on the whole mission branch. */
  async function runningMission() {
    const mission = data<{ id: string; approvalRequestId: string }>(await request(server()).post(base)
      .set(auth(world.tokens.dev))
      .send({
        repoId: world.repoId, name: 'demo', planPath: 'docs/plan.md', model: 'deepseek/model',
        reviewModel: 'deepseek/reviewer', costCapUsd: 5,
      }).expect(201));
    await request(server()).post(`/api/approvals/${mission.approvalRequestId}/decisions`).set(auth(world.tokens.root))
      .send({ decision: 'approve' }).expect(200);
    const checkpoint = await db.fleetMissionCheckpoint.create({
      data: {
        missionId: mission.id, number: 1, phaseNumber: 1,
        headSha: HEAD, baseSha: BASE, prNumber: 7, prUrl: 'https://github.com/acme/app/pull/7',
        changes: CHANGES, preparedAt: new Date(),
      },
    });
    return { mission, checkpoint };
  }
  const jobsOf = (missionId: string) => db.fleetJob.findMany({
    where: { missionId }, orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }],
  });
  const checkpointOf = (id: string) => db.fleetMissionCheckpoint.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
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

  it('AC-1: tick dispatches one AGENT review job for a prepared checkpoint', async () => {
    const { mission, checkpoint } = await runningMission();
    await tick();
    const jobs = await jobsOf(mission.id);
    expect(jobs).toHaveLength(1);
    const [job] = jobs;
    expect(job).toMatchObject({
      command: 'AGENT', missionId: mission.id, missionPhaseId: null,
      missionReviewKey: `${checkpoint.id}:1`, ref: HEAD, feature: 'mission-demo',
    });
    expect(job.agentInput).toEqual({
      name: 'koda-job-review', model: 'deepseek/reviewer', timeoutSec: 1800,
      task: buildReviewTask({
        missionName: 'demo', planPath: 'docs/plan.md', baseSha: BASE, headSha: HEAD, changes: CHANGES as GateChange[],
      }),
    });
    expect(job.maxCostUsd.toFixed(4)).toBe('5.0000');
    expect(await checkpointOf(checkpoint.id)).toMatchObject({ reviewJobId: job.id, reviewAttempt: 1, reviewed: false });
  });

  it('AC-2: a second tick while the review job is live dispatches no other job', async () => {
    const { mission, checkpoint } = await runningMission();
    await tick();
    await tick(new Date(Date.now() + 60_000));
    expect(await jobsOf(mission.id)).toHaveLength(1);
    expect(await checkpointOf(checkpoint.id)).toMatchObject({ reviewAttempt: 1, reviewJobId: expect.any(String) });
  });

  it('stores the verdict of a completed review job on its checkpoint', async () => {
    const { mission, checkpoint } = await runningMission();
    await tick();
    const [job] = await jobsOf(mission.id);
    await db.fleetJob.update({
      where: { id: job.id },
      data: {
        state: 'COMPLETED', finishedAt: new Date(),
        agentResult: completed(verdictOutput({ findings: [{ severity: 'minor', path: 'src/b.ts', summary: 'a nit' }] })),
      },
    });
    await tick(new Date(Date.now() + 60_000));
    expect(await checkpointOf(checkpoint.id)).toMatchObject({
      reviewed: true, outcome: null, findings: [{ severity: 'minor', source: 'review', text: 'src/b.ts: a nit' }],
    });
  });

  it('US-004 AC-13: the next review after an approved reviewModel change runs with that model', async () => {
    const { mission } = await runningMission();

    const asked = data<{ change: { approvalRequestId: string } }>(await request(server())
      .post(`${base}/${mission.id}/limits`).set(auth(world.tokens.dev))
      .send({ reviewModel: 'deepseek/newreviewer' }).expect(200));
    await request(server()).post(`/api/approvals/${asked.change.approvalRequestId}/decisions`)
      .set(auth(world.tokens.root)).send({ decision: 'approve' }).expect(200);
    expect((await db.fleetMission.findUniqueOrThrow({ where: { id: mission.id } })).reviewModel)
      .toBe('deepseek/newreviewer');

    await tick();

    const jobs = await jobsOf(mission.id);
    expect(jobs.map((job) => job.command)).toEqual(['AGENT']);
    expect(jobs[0].agentInput).toMatchObject({ name: 'koda-job-review', model: 'deepseek/newreviewer' });
    expect(jobs[0].maxCostUsd.toFixed(4)).toBe('5.0000');
  });

  it('dispatches the second attempt after an unreadable review', async () => {
    const { mission, checkpoint } = await runningMission();
    await tick();
    const [first] = await jobsOf(mission.id);
    await db.fleetJob.update({
      where: { id: first.id }, data: { state: 'COMPLETED', finishedAt: new Date(), agentResult: completed('no verdict') },
    });
    await tick(new Date(Date.now() + 60_000));
    const jobs = await jobsOf(mission.id);
    expect(jobs.map((job) => job.missionReviewKey)).toEqual([`${checkpoint.id}:1`, `${checkpoint.id}:2`]);
    expect(jobs[1]).toMatchObject({ command: 'AGENT', ref: HEAD, feature: 'mission-demo' });
    expect(await checkpointOf(checkpoint.id)).toMatchObject({ reviewAttempt: 2, reviewJobId: jobs[1].id, outcome: null });
  });

  it('US-006 AC-1: a tick that ends a checkpoint with a pull request as findings leaves one fleet_mission_checkpoint event', async () => {
    const { mission, checkpoint } = await runningMission();
    await db.fleetMissionCheckpoint.update({
      where: { id: checkpoint.id }, data: { reviewed: true, ciState: null, reviewJobId: null },
    });
    const github = app.get(GitHubAppClient);
    vi.spyOn(github, 'mintReviewToken').mockResolvedValue({ token: 'review', expiresAt: new Date() });
    vi.spyOn(github, 'readCommitCi').mockResolvedValue({ state: 'red', failed: ['build'] });

    await tick();

    expect(await checkpointOf(checkpoint.id)).toMatchObject({ outcome: 'findings', ciState: 'red' });
    const events = await db.outboxEvent.findMany({ where: { type: FLEET_MISSION_CHECKPOINT } });
    expect(events).toHaveLength(1);
    expect(events[0].eventId).toBe(checkpoint.id);
    expect(JSON.parse(events[0].payload)).toEqual({
      checkpointId: checkpoint.id, missionId: mission.id, projectId: world.projectId,
    });
  });

  it('US-006 AC-4: the started application registers the handler of fleet_mission_checkpoint', async () => {
    const subscriber = app.get(MissionCheckpointCommentSubscriber);
    expect(app.get(FanOutPublisher).getHandlers(FLEET_MISSION_CHECKPOINT)).toContain(subscriber.handle);
  });
});

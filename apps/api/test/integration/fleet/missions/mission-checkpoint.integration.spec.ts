import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../../src/generated/prisma/client';
import { GitHubAppClient } from '../../../../src/fleet/git-broker/github-app-client';
import {
  MISSION_REPOSITORY, type CheckpointPatch, type IMissionRepository,
} from '../../../../src/fleet/missions/domain/mission.domain';
import { MissionTicker } from '../../../../src/fleet/missions/mission.ticker';
import { fixtureDb, withTestActor } from '../../../helpers/action-context';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

const HEAD = 'b'.repeat(40);
const BASE = 'a'.repeat(40);
const PR_URL = 'https://github.com/acme/app/pull/7';
const CHANGES = [{ id: 'C1', kind: 'deleted_test', path: 'src/a.spec.ts' }];
const MAJOR = { severity: 'major', path: 'src/a.ts', summary: 'a real problem' };
const FINDINGS = [
  { severity: 'major', source: 'review', text: 'src/a.ts: a real problem' },
  { severity: 'blocker', source: 'protected', text: "Restore the default branch's version of .gitlab/ci.yml." },
];
const completed = (output: string) => ({
  status: 'completed', output, truncated: false, deniedAsks: [], deniedAsksTruncated: false,
});
const verdictOutput = (over: object = {}) =>
  `Reviewed.\n\`\`\`json\n${JSON.stringify({ rulings: [{ id: 'C1', verdict: 'justified' }], findings: [], ...over })}\n\`\`\``;

describeIntegration('mission checkpoint (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  /** How many times the forge was asked for the CI: once a pass or two must not make it twice. */
  let ciReads = 0;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const base = '/api/projects/web/fleet/missions';
  const tick = (at = new Date()) => app.get(MissionTicker).tick(at);

  /** An approved, running mission with a review model, on a plan of one phase. */
  async function runningMission() {
    const mission = data<{ id: string; approvalRequestId: string }>(await request(server()).post(base)
      .set(auth(world.tokens.dev))
      .send({
        repoId: world.repoId, name: 'demo', planPath: 'docs/plan.md', model: 'deepseek/model',
        reviewModel: 'deepseek/reviewer', costCapUsd: 5,
      }).expect(201));
    await request(server()).post(`/api/approvals/${mission.approvalRequestId}/decisions`).set(auth(world.tokens.root))
      .send({ decision: 'approve' }).expect(200);
    return mission;
  }

  /** A phase that has already run green, as its job left it. */
  const greenPhase = (missionId: string, number: number, status: 'done' | 'plan_complete') => db.fleetMissionPhase.create({
    data: {
      missionId, number, attempt: 1, outcome: 'green', status, summary: 'built', unverified: [],
      progressed: true, headSha: HEAD,
    },
  });
  /** Five green phases, which is what makes the first checkpoint due. */
  const fiveGreenPhases = (missionId: string) =>
    Promise.all([1, 2, 3, 4, 5].map((number) => greenPhase(missionId, number, 'done')));
  const jobsOf = (missionId: string) => db.fleetJob.findMany({
    where: { missionId }, orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }],
  });
  const checkpointOf = (missionId: string) => db.fleetMissionCheckpoint.findFirstOrThrow({ where: { missionId } });
  const missionRow = (id: string) => db.fleetMission.findUniqueOrThrow({ where: { id } });

  /** Ticks until the review job of the checkpoint exists, and ends that job with a verdict. */
  async function reviewEnds(missionId: string, output: string) {
    await tick();
    await tick();
    const review = (await jobsOf(missionId)).find((job) => job.command === 'AGENT');
    if (!review) throw new Error('no review job was dispatched');
    await db.fleetJob.update({
      where: { id: review.id },
      data: { state: 'COMPLETED', finishedAt: new Date(), agentResult: completed(output) },
    });
    await tick();
  }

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
    ciReads = 0;
    const github = app.get(GitHubAppClient);
    vi.spyOn(github, 'mintReadOnlyToken').mockImplementation(async () => ({ token: 'read-only', expiresAt: new Date() }));
    vi.spyOn(github, 'mintReviewToken').mockImplementation(async () => ({ token: 'review-token', expiresAt: new Date() }));
    vi.spyOn(github, 'getFile').mockImplementation(async () => ({ sha: 'a'.repeat(40), size: 4, content: Buffer.from('plan') }));
    vi.spyOn(github, 'findBranchHead').mockImplementation(async () => null);
    vi.spyOn(github, 'getBranchHead').mockImplementation(async (_token, _owner, _name, branch) => (
      branch === 'mission/demo' ? HEAD : BASE
    ));
    vi.spyOn(github, 'compareCommits').mockImplementation(async () => ({ mergeBaseSha: BASE, aheadBy: 3 }));
    vi.spyOn(github, 'findOpenPullRequest').mockImplementation(async () => null);
    vi.spyOn(github, 'createPullRequest').mockImplementation(async () => ({
      kind: 'created', number: 7, url: PR_URL, headSha: HEAD,
    }));
    vi.spyOn(github, 'listPullRequestFiles').mockImplementation(async () => ({ files: [], capped: false }));
    vi.spyOn(github, 'getTree').mockImplementation(async () => ({ entries: [], truncated: false }));
    vi.spyOn(github, 'readCommitCi').mockImplementation(async () => { ciReads += 1; return { state: 'green', failed: [] }; });
    await db.fleetCommand.deleteMany();
    await db.fleetMission.deleteMany();
    await db.fleetJob.deleteMany();
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.outboxEvent.deleteMany();
  });

  it('AC-12: the phase dispatched after a checkpoint with a major finding gets its text in the task', async () => {
    const mission = await runningMission();
    await fiveGreenPhases(mission.id);
    await reviewEnds(mission.id, verdictOutput({ findings: [MAJOR] }));
    await tick();
    expect(await checkpointOf(mission.id)).toMatchObject({ outcome: 'findings', ciState: 'green' });

    await tick();
    const phaseJob = (await jobsOf(mission.id)).find((job) => job.command === 'PHASE');
    if (!phaseJob) throw new Error('no phase job was dispatched');
    expect(phaseJob).toMatchObject({ command: 'PHASE', missionPhaseId: expect.any(String) });
    const input = phaseJob.phaseInput as { task: string; number: number };
    expect(input).toMatchObject({ number: 6 });
    expect(input.task).toContain('This is phase 6 of mission "demo".');
    expect(input.task).toContain('    > major: src/a.ts: a real problem');
  });

  it('AC-13: completes a mission with plan_complete after its last phase reported it and the checkpoint ended clean', async () => {
    const mission = await runningMission();
    await greenPhase(mission.id, 1, 'plan_complete');
    await reviewEnds(mission.id, verdictOutput());
    await tick();
    expect(await checkpointOf(mission.id)).toMatchObject({
      outcome: 'clean', ciState: 'green', findings: [], finishedAt: expect.any(Date),
    });
    expect((await missionRow(mission.id)).state).toBe('RUNNING');

    await tick();
    expect(await missionRow(mission.id)).toMatchObject({ state: 'COMPLETED', stopReason: 'plan_complete' });
    expect((await jobsOf(mission.id)).map((job) => job.command)).toEqual(['AGENT']);
  });

  it('AC-14: answers the mission checkpoints with their findings', async () => {
    const mission = await runningMission();
    const checkpoint = await db.fleetMissionCheckpoint.create({
      data: {
        missionId: mission.id, number: 1, phaseNumber: 2, headSha: HEAD, baseSha: BASE, prNumber: 7, prUrl: PR_URL,
        preparedAt: new Date(), changes: CHANGES, violations: ['.gitlab/ci.yml'], reviewAttempt: 1,
        reviewJobId: 'job-1', reviewed: true, findings: FINDINGS, ciState: 'red', outcome: 'findings',
        finishedAt: new Date(),
      },
    });
    const detail = data<{ checkpoints: Record<string, unknown>[] }>(
      await request(server()).get(`${base}/${mission.id}`).set(auth(world.tokens.dev)).expect(200),
    );
    expect(detail.checkpoints).toHaveLength(1);
    expect(detail.checkpoints[0]).toMatchObject({
      id: checkpoint.id, number: 1, phaseNumber: 2, headSha: HEAD, baseSha: BASE, prNumber: 7, prUrl: PR_URL,
      changes: CHANGES, violations: ['.gitlab/ci.yml'], reviewAttempt: 1, reviewJobId: 'job-1', reviewed: true,
      findings: FINDINGS, ciState: 'red', outcome: 'findings', detail: null,
    });
    expect(Object.keys(detail.checkpoints[0]).sort()).toEqual([
      'baseSha', 'changes', 'ciState', 'createdAt', 'detail', 'findings', 'finishedAt', 'headSha', 'id', 'mergeOutcome', 'mergeSha', 'number',
      'outcome', 'phaseNumber', 'prNumber', 'prUrl', 'preparedAt', 'reviewAttempt', 'reviewJobId', 'reviewed',
      'violations',
    ]);
    const [stored] = detail.checkpoints;
    expect(stored.preparedAt).toEqual(expect.any(String));
    expect(stored.finishedAt).toEqual(expect.any(String));
  });

  it('AC-1: claims one read of the CI, so that only one pass between the reads of it lands', async () => {
    const mission = await runningMission();
    const repo = app.get<IMissionRepository>(MISSION_REPOSITORY);
    const checkpoint = await db.fleetMissionCheckpoint.create({
      data: { missionId: mission.id, number: 1, phaseNumber: 1, headSha: HEAD, preparedAt: new Date(), reviewed: true },
    });
    const claim = (patch: CheckpointPatch, ciReadAtBefore: Date) =>
      withTestActor({ type: 'USER', id: world.ids.dev }, () => repo.updateCheckpoint(checkpoint.id, patch, { ciReadAtBefore }));
    const cutoff = new Date(Date.now() - 60_000);

    // A checkpoint whose CI was never read is claimed once: the second pass of the same minute writes nothing.
    expect(await claim({ ciReadAt: new Date() }, cutoff)).toBe(true);
    expect(await claim({ waitSince: new Date() }, cutoff)).toBe(false);
    expect(await db.fleetMissionCheckpoint.findUniqueOrThrow({ where: { id: checkpoint.id } }))
      .toMatchObject({ waitSince: null });
    // A read a minute old is due again, and the pass right after it is not.
    const later = new Date(Date.now() + 60_000);
    expect(await claim({ ciReadAt: later }, later)).toBe(true);
    expect(await claim({ detail: 'late' }, new Date(later.getTime() - 60_000))).toBe(false);
    expect(await db.fleetMissionCheckpoint.findUniqueOrThrow({ where: { id: checkpoint.id } }))
      .toMatchObject({ detail: null, ciReadAt: later });
  });

  it('AC-1: two ticks at once read the CI of a checkpoint once', async () => {
    const mission = await runningMission();
    await db.fleetMissionCheckpoint.create({
      data: {
        missionId: mission.id, number: 1, phaseNumber: 1, headSha: HEAD, baseSha: BASE, prNumber: 7, prUrl: PR_URL,
        preparedAt: new Date(), changes: CHANGES, reviewed: true,
      },
    });

    await Promise.all([tick(), tick()]);

    expect(ciReads).toBe(1);
    expect(await checkpointOf(mission.id)).toMatchObject({ outcome: 'clean', ciState: 'green' });
  });
});

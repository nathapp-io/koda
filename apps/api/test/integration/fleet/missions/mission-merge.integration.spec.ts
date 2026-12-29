import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../../src/generated/prisma/client';
import { GitHubAppClient } from '../../../../src/fleet/git-broker/github-app-client';
import { MissionTicker } from '../../../../src/fleet/missions/mission.ticker';
import { fixtureDb } from '../../../helpers/action-context';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

const HEAD = 'b'.repeat(40);
const BASE = 'a'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const PR_URL = 'https://github.com/acme/app/pull/7';
const completed = (output: string) => ({
  status: 'completed', output, truncated: false, deniedAsks: [], deniedAsksTruncated: false,
});
const verdictOutput = () =>
  `Reviewed.\n\`\`\`json\n${JSON.stringify({ rulings: [], findings: [] })}\n\`\`\``;

describeIntegration('mission merge step (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const base = '/api/projects/web/fleet/missions';
  const tick = (at = new Date()) => app.get(MissionTicker).tick(at);

  /** An approved, running mission on a repository that lets koda merge, on a plan of one phase. */
  async function runningMission() {
    await db.fleetRepo.update({ where: { id: world.repoId }, data: { missionMerge: true } });
    const mission = data<{ id: string; approvalRequestId: string; mergeAllowed: boolean }>(
      await request(server()).post(base)
        .set(auth(world.tokens.dev))
        .send({
          repoId: world.repoId, name: 'demo', planPath: 'docs/plan.md', model: 'deepseek/model',
          reviewModel: 'deepseek/reviewer', costCapUsd: 5,
        }).expect(201));
    expect(mission.mergeAllowed).toBe(true);
    await request(server()).post(`/api/approvals/${mission.approvalRequestId}/decisions`).set(auth(world.tokens.root))
      .send({ decision: 'approve' }).expect(200);
    return mission;
  }

  /** The one phase of the mission, already run green and reported the plan complete. */
  const planCompletePhase = (missionId: string) => db.fleetMissionPhase.create({
    data: {
      missionId, number: 1, attempt: 1, outcome: 'green', status: 'plan_complete', summary: 'built', unverified: [],
      progressed: true, headSha: HEAD,
    },
  });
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
    const github = app.get(GitHubAppClient);
    vi.spyOn(github, 'mintReadOnlyToken').mockImplementation(async () => ({ token: 'read-only', expiresAt: new Date() }));
    vi.spyOn(github, 'mintReviewToken').mockImplementation(async () => ({ token: 'review-token', expiresAt: new Date() }));
    vi.spyOn(github, 'mintMergeToken').mockImplementation(async () => ({ token: 'merge-token', expiresAt: new Date() }));
    vi.spyOn(github, 'getFile').mockImplementation(async () => ({ sha: 'a'.repeat(40), size: 4, content: Buffer.from('plan') }));
    vi.spyOn(github, 'findBranchHead').mockImplementation(async () => null);
    vi.spyOn(github, 'getBranchHead').mockImplementation(async (_token, _owner, _name, branch) => (
      branch === 'mission/demo' ? HEAD : BASE
    ));
    vi.spyOn(github, 'compareCommits').mockImplementation(async () => ({ mergeBaseSha: BASE, aheadBy: 3 }));
    vi.spyOn(github, 'findOpenPullRequest').mockImplementation(async () => ({
      number: 7, url: PR_URL, headSha: HEAD,
    }));
    vi.spyOn(github, 'createPullRequest').mockImplementation(async () => ({
      kind: 'created', number: 7, url: PR_URL, headSha: HEAD,
    }));
    vi.spyOn(github, 'getPullRequest').mockImplementation(async () => ({
      number: 7, state: 'open', draft: false, merged: false, mergedAt: null, mergedBy: null, mergeSha: null,
      url: PR_URL, title: 'Mission demo', headSha: HEAD,
    }));
    vi.spyOn(github, 'listPullRequestFiles').mockImplementation(async () => ({ files: [], capped: false }));
    vi.spyOn(github, 'getTree').mockImplementation(async () => ({ entries: [], truncated: false }));
    vi.spyOn(github, 'readCommitCi').mockImplementation(async () => ({ state: 'green', failed: [] }));
    vi.spyOn(github, 'isBranchProtected').mockImplementation(async () => true);
    vi.spyOn(github, 'mergePullRequest').mockImplementation(async () => ({ kind: 'merged', sha: MERGE_SHA }));
    await db.fleetCommand.deleteMany();
    await db.fleetMission.deleteMany();
    await db.fleetJob.deleteMany();
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.outboxEvent.deleteMany();
  });

  it('AC-14: completes the mission once the forge merged its clean checkpoint', async () => {
    const mission = await runningMission();
    await planCompletePhase(mission.id);
    await reviewEnds(mission.id, verdictOutput());

    // A clean checkpoint with green CI and a mission that may merge enters the merge step instead of ending.
    await tick();
    expect(await checkpointOf(mission.id)).toMatchObject({
      outcome: null, ciState: 'green', mergeOutcome: null, mergeSha: null, ciReadAt: null, waitSince: null,
    });
    expect((await missionRow(mission.id)).state).toBe('RUNNING');

    await tick();
    expect(app.get(GitHubAppClient).mergePullRequest).toHaveBeenCalledWith('merge-token', 'acme', 'app', 7, {
      sha: HEAD, title: 'Merge mission demo, checkpoint 1 (#7)',
    });
    expect(await checkpointOf(mission.id)).toMatchObject({
      outcome: 'clean', ciState: 'green', mergeOutcome: 'merged', mergeSha: MERGE_SHA, detail: null,
      finishedAt: expect.any(Date),
    });
    expect((await missionRow(mission.id)).state).toBe('RUNNING');

    await tick();
    expect(await missionRow(mission.id)).toMatchObject({ state: 'COMPLETED', stopReason: 'plan_complete' });
    expect((await jobsOf(mission.id)).map((job) => job.command)).toEqual(['AGENT']);
  });
});

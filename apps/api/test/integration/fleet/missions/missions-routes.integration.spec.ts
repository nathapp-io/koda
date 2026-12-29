import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { PrismaClient } from '../../../../src/generated/prisma/client';
import { grantKeys, seedWaitPolicy } from '../../../../src/approvals/test-helpers/approval-fixtures';
import type { PhaseAssign } from '../../../../src/fleet/common/phase-jobs';
import type { SyncRequest, SyncResponse } from '../../../../src/fleet/common/protocol';
import { GitHubAppClient } from '../../../../src/fleet/git-broker/github-app-client';
import { FleetJobsService } from '../../../../src/fleet/jobs/fleet-jobs.service';
import { DEFAULT_PROTECTED_PATHS } from '../../../../src/fleet/missions/protected-paths';
import { PermissionCache } from '../../../../src/permissions/permission-cache';
import { fixtureDb, withTestActor } from '../../../helpers/action-context';
import { apiSentence } from '../../../helpers/api-sentence';
import {
  enrollRunner, FLEET_CAPS, FleetHttpWorld, rosterFleetAgent, seedFleetHttpAgent, seedFleetHttpWorld, syncBody,
} from '../../../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface Mission {
  id: string; state: string; stopReason: string | null; approvalRequestId: string; protectedPaths: string[];
  reviewModel: string | null; mergeAllowed: boolean;
}

describeIntegration('project mission routes (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  const forgeReadOutsideTransaction: boolean[] = [];
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const base = '/api/projects/web/fleet/missions';
  const body = () => ({
    repoId: world.repoId, name: 'demo', planPath: 'docs/plan.md', model: 'deepseek/model',
    reviewModel: 'deepseek/reviewer', costCapUsd: 5,
  });
  const post = (path: string, token: string, payload: object = {}) => request(server()).post(`${base}${path}`).set(auth(token)).send(payload);
  const get = (path: string, token: string) => request(server()).get(`${base}${path}`).set(auth(token));
  const start = async (over: object = {}) => data<Mission>(await post('', world.tokens.dev, { ...body(), ...over }).expect(201));
  const decide = (requestId: string, token: string, decision: 'approve' | 'reject' = 'approve') =>
    request(server()).post(`/api/approvals/${requestId}/decisions`).set(auth(token)).send({ decision });
  const running = async () => {
    const mission = await start();
    await decide(mission.approvalRequestId, world.tokens.root).expect(200);
    return mission;
  };
  const stateOf = async (id: string) => (await db.fleetMission.findUniqueOrThrow({ where: { id } })).state;
  const actionsOf = async (id: string) =>
    (await db.fleetActivity.findMany({ where: { entityType: 'mission', entityId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }))
      .map((row) => row.action);

  /** A phase row with one question, as the engine writes them. */
  const seedQuestion = async (missionId: string) => {
    const phase = await db.fleetMissionPhase.create({ data: { missionId, number: 1, attempt: 1, unverified: [] } });
    const item = await db.fleetMissionItem.create({ data: { missionId, phaseId: phase.id, kind: 'question', text: 'Which one?' } });
    return { phase, item };
  };
  /** A phase the engine ran green, as its job left it. */
  const seedGreenPhase = (missionId: string, number = 1) => db.fleetMissionPhase.create({
    data: {
      missionId, number, attempt: 1, outcome: 'green', status: 'done', summary: 'built', unverified: [], progressed: true,
    },
  });
  /** What the mission's jobs have cost: the ledger a resume and the detail read. */
  const seedJobCost = (missionId: string, costSpentUsd: number) => db.fleetJob.create({
    data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'refs/heads/trunk', command: 'PHASE', feature: 'mission-demo',
      profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, missionId, costSpentUsd,
    },
  });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    agent = await seedFleetHttpAgent(server(), world.tokens.root);
    await rosterFleetAgent(db, agent.id, world.projectId);
    // The outsider holds one unrelated key on the project: a member with no mission key.
    await grantKeys(db, { type: 'USER', id: world.ids.outsider }, ['ticket.read'], world.projectId);
    await app.get(PermissionCache).invalidate();
  }, 120_000);
  afterAll(async () => { await app?.close(); });
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    resetThrottle(app);
    forgeReadOutsideTransaction.length = 0;
    const github = app.get(GitHubAppClient);
    const check = () => { forgeReadOutsideTransaction.push(!app.get<ITransactionManager>(TRANSACTION_MANAGER).isInTransaction()); };
    vi.spyOn(github, 'mintReadOnlyToken').mockImplementation(async () => { check(); return { token: 'read-only', expiresAt: new Date() }; });
    vi.spyOn(github, 'getFile').mockImplementation(async (_token, _owner, _name, path) => {
      check();
      return path === 'docs/missing.md' ? null : { sha: 'a'.repeat(40), size: 4, content: Buffer.from('plan') };
    });
    // No branch of the mission's name on the forge, unless a test says so (US-003).
    vi.spyOn(github, 'findBranchHead').mockImplementation(async () => { check(); return null; });
    await db.fleetJob.deleteMany();
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.fleetMission.deleteMany();
    await db.fleetActivity.deleteMany({ where: { entityType: 'mission' } });
  });

  it('AC-7/8: lists plan files on the default branch and propagates forge truncation', async () => {
    await db.fleetRepo.update({ where: { id: world.repoId }, data: { defaultBranch: 'main' } });
    const github = app.get(GitHubAppClient);
    vi.spyOn(github, 'getTree').mockResolvedValue({
      entries: [{ path: 'docs/PLAN.md', type: 'blob', sha: 'sha', size: 1 }], truncated: false,
    });
    expect(data(await get(`/plan-files?repoId=${world.repoId}`, world.tokens.dev).expect(200)))
      .toEqual({ ref: 'main', files: ['docs/PLAN.md'], truncated: false });
    vi.spyOn(github, 'getTree').mockResolvedValue({
      entries: [{ path: 'docs/PLAN.md', type: 'blob', sha: 'sha', size: 1 }], truncated: true,
    });
    expect(data<{ truncated: boolean }>(await get(`/plan-files?repoId=${world.repoId}`, world.tokens.dev).expect(200)).truncated).toBe(true);
  });

  it('AC-9: requires fleet.mission.create to list plan files', async () => {
    await get(`/plan-files?repoId=${world.repoId}`, world.tokens.outsider).expect(403);
  });

  it('AC-10/11: refuses foreign and GitLab repositories', async () => {
    const foreign = await get(`/plan-files?repoId=${world.foreignRepoId}`, world.tokens.dev).expect(404);
    expect(foreign.body.message).toBe('This fleet repository is not part of this project');
    await db.fleetRepo.update({ where: { id: world.repoId }, data: { provider: 'gitlab' } });
    try {
      const refused = await get(`/plan-files?repoId=${world.repoId}`, world.tokens.dev).expect(409);
      expect(refused.body.message).toBe('Missions work with GitHub repositories only for now');
    } finally {
      await db.fleetRepo.update({ where: { id: world.repoId }, data: { provider: 'github' } });
    }
  });

  it('answers 403 on every route without its key', async () => {
    const mission = await running();
    const { item } = await seedQuestion(mission.id);
    const reads = [get('', world.tokens.outsider), get(`/${mission.id}`, world.tokens.outsider)];
    const writes = [
      post('', world.tokens.viewer, body()),
      post(`/${mission.id}/pause`, world.tokens.viewer),
      post(`/${mission.id}/resume`, world.tokens.viewer),
      post(`/${mission.id}/stop`, world.tokens.viewer),
      post(`/${mission.id}/items/${item.id}/answer`, world.tokens.viewer, { answer: 'x' }),
    ];
    for (const refused of [...reads, ...writes]) await refused.expect(403);
    expect(await stateOf(mission.id)).toBe('RUNNING');
    expect(await db.fleetMission.count()).toBe(1);
    await get(`/${mission.id}`, world.tokens.viewer).expect(200);
  });

  it('answers 404 for a mission of another project on every route', async () => {
    const other = await db.fleetMission.create({
      data: {
        projectId: world.opsProjectId, repoId: world.foreignRepoId, name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md',
        model: 'deepseek/model', costCapUsd: 5, protectedPaths: [], createdByType: 'USER', createdById: world.ids.root, state: 'RUNNING',
      },
    });
    const { item } = await seedQuestion(other.id);
    const token = world.tokens.dev;
    for (const missing of [
      get(`/${other.id}`, token), post(`/${other.id}/pause`, token), post(`/${other.id}/resume`, token),
      post(`/${other.id}/stop`, token), post(`/${other.id}/items/${item.id}/answer`, token, { answer: 'x' }),
    ]) await missing.expect(404);
    expect(await stateOf(other.id)).toBe('RUNNING');
    expect(data<{ records: unknown[] }>(await get('', token).expect(200)).records).toEqual([]);
    await post('', token, { ...body(), repoId: world.foreignRepoId }).expect(404);
  });

  it('AC-1 to AC-4: snapshots missionMerge through HTTP and approval input', async () => {
    await db.fleetRepo.update({ where: { id: world.repoId }, data: { missionMerge: true } });
    const enabled = await start();
    expect(enabled.mergeAllowed).toBe(true);
    const enabledAsk = await db.approvalRequest.findUniqueOrThrow({ where: { id: enabled.approvalRequestId } });
    expect(enabledAsk.input).toMatchObject({ kodaMayMerge: true });

    await post(`/${enabled.id}/stop`, world.tokens.dev).expect(200);
    await db.fleetRepo.update({ where: { id: world.repoId }, data: { missionMerge: false } });
    const disabled = await start({ name: 'disabled' });
    expect(disabled.mergeAllowed).toBe(false);
    const disabledAsk = await db.approvalRequest.findUniqueOrThrow({ where: { id: disabled.approvalRequestId } });
    expect(disabledAsk.input).toMatchObject({ kodaMayMerge: false });

    await post(`/${disabled.id}/stop`, world.tokens.dev).expect(200);
    const laterEnabled = await start({ name: 'later-enabled' });
    await db.fleetRepo.update({ where: { id: world.repoId }, data: { missionMerge: true } });
    expect((data<Mission>(await get(`/${laterEnabled.id}`, world.tokens.dev).expect(200))).mergeAllowed).toBe(false);
  });

  it('answers 201 with the review model of the new mission', async () => {
    const mission = data<Mission>(await post('', world.tokens.dev, { ...body(), reviewModel: 'deepseek/other' }).expect(201));
    expect(mission.reviewModel).toBe('deepseek/other');
  });

  it('refuses a mission that names no review model', async () => {
    const { reviewModel: _reviewModel, ...withoutReviewModel } = body();
    await post('', world.tokens.dev, withoutReviewModel).expect(400);
    expect(await db.fleetMission.count()).toBe(0);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('the approval request of a new mission holds its review model', async () => {
    const mission = await start({ reviewModel: 'deepseek/other' });
    const ask = await db.approvalRequest.findUniqueOrThrow({ where: { id: mission.approvalRequestId } });
    expect(ask.input).toMatchObject({ reviewModel: 'deepseek/other' });
    expect(data<{ details: object }>(await request(server()).get(`/api/approvals/${ask.id}`).set(auth(world.tokens.root)).expect(200)).details)
      .toMatchObject({ kind: 'mission', reviewModel: 'deepseek/other' });
  });

  it('creates, approves, pauses, resumes and stops', async () => {
    const mission = await start({ protectedPaths: ['deploy/**'] });
    expect(mission).toMatchObject({
      state: 'PENDING', branch: 'mission/demo', costCapUsd: '5.0000', maxPhases: 50, minutesPerPhase: 60,
      protectedPaths: [...DEFAULT_PROTECTED_PATHS, 'deploy/**'], createdBy: { type: 'USER', id: world.ids.dev },
    });
    expect(forgeReadOutsideTransaction).toEqual([true, true, true, true]);
    const ask = await db.approvalRequest.findUniqueOrThrow({ where: { id: mission.approvalRequestId } });
    expect(ask).toMatchObject({ permissionKey: 'fleet.mission.start', requiredMode: 'human', onBehalfOfId: world.ids.dev });
    expect(data<{ details: object }>(await request(server()).get(`/api/approvals/${ask.id}`).set(auth(world.tokens.root)).expect(200)).details)
      .toMatchObject({
        kind: 'mission', repository: 'acme/app', planPath: 'docs/plan.md', gatesRunOnRunnerHostOutsideSandbox: true,
        planNotice: { en: apiSentence('fleet', ['missions', 'planReadEveryPhase']), zh: expect.stringContaining('计划') },
      });
    expect(ask.input).toMatchObject({ planNotice: { en: apiSentence('fleet', ['missions', 'planReadEveryPhase']) } });

    // `fleet.mission.start` is a person's to give: an agent that holds it is refused.
    await decide(ask.id, agent.apiKey).expect(403);
    expect(await stateOf(mission.id)).toBe('PENDING');
    await post(`/${mission.id}/pause`, world.tokens.dev).expect(409);

    expect(data<{ status: string }>(await decide(ask.id, world.tokens.root).expect(200)).status).toBe('executed');
    expect(await stateOf(mission.id)).toBe('RUNNING');
    expect(data<Mission>(await post(`/${mission.id}/pause`, world.tokens.dev).expect(200)).state).toBe('PAUSED');
    await post(`/${mission.id}/pause`, world.tokens.dev).expect(409);
    expect(data<Mission>(await post(`/${mission.id}/resume`, world.tokens.dev).expect(200)).state).toBe('RUNNING');
    expect(data<Mission>(await post(`/${mission.id}/stop`, world.tokens.dev).expect(200)))
      .toMatchObject({ state: 'STOPPED', stopReason: 'stopped_by_person' });
    await post(`/${mission.id}/stop`, world.tokens.dev).expect(409);

    expect(await actionsOf(mission.id)).toEqual(['mission.created', 'mission.approved', 'mission.paused', 'mission.resumed', 'mission.stopped']);
    expect((await db.auditEntry.findMany({ where: { resourceType: 'mission', resourceId: mission.id } })).map((row) => row.key).sort())
      .toEqual(['fleet.mission.create', 'fleet.mission.start', 'fleet.mission.steer', 'fleet.mission.steer', 'fleet.mission.steer']);
    expect(data<{ records: Mission[] }>(await get('', world.tokens.viewer).expect(200)).records.map((m) => m.id)).toEqual([mission.id]);
  });

  it('as for a flow: creating is not approving, and only a person who holds the start key confirms their own', async () => {
    const binding = await grantKeys(db, { type: 'USER', id: world.ids.viewer }, ['fleet.mission.create'], world.projectId);
    try {
      await app.get(PermissionCache).invalidate();
      const byViewer = data<Mission>(await post('', world.tokens.viewer, body()).expect(201));
      await decide(byViewer.approvalRequestId, world.tokens.viewer).expect(403);
      expect(await stateOf(byViewer.id)).toBe('PENDING');
      await post(`/${byViewer.id}/stop`, world.tokens.dev).expect(200);
    } finally {
      await db.roleBinding.delete({ where: { id: binding.id } });
      await app.get(PermissionCache).invalidate();
    }

    // The developer role holds `fleet.mission.start`.
    const byDeveloper = await start({ name: 'second' });
    await decide(byDeveloper.approvalRequestId, world.tokens.dev).expect(200);
    expect(await stateOf(byDeveloper.id)).toBe('RUNNING');
    await post(`/${byDeveloper.id}/stop`, world.tokens.dev).expect(200);

    const byAgent = data<Mission>(await post('', agent.apiKey, { ...body(), name: 'third' }).expect(201));
    await decide(byAgent.approvalRequestId, agent.apiKey).expect(403);
    expect(await stateOf(byAgent.id)).toBe('PENDING');
  });

  it('a rejected start stops the mission, and a stop before approval closes the request', async () => {
    const rejected = await start();
    await decide(rejected.approvalRequestId, world.tokens.root, 'reject').expect(200);
    expect(await db.fleetMission.findUniqueOrThrow({ where: { id: rejected.id } }))
      .toMatchObject({ state: 'STOPPED', stopReason: 'approval_rejected' });

    const stopped = await start({ name: 'second' });
    await post(`/${stopped.id}/stop`, world.tokens.dev).expect(200);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: stopped.approvalRequestId } })).status).toBe('cancelled');
  });

  it('a stop cancels the live phase job', async () => {
    const mission = await running();
    const input: PhaseAssign = {
      branch: 'mission/demo', missionName: 'demo', number: 1, task: 'Do the next step', model: 'deepseek/model',
      timeoutSec: 3600, protectedPaths: ['.github/workflows/**'],
    };
    const dispatched = await withTestActor({ type: 'USER', id: world.ids.dev }, () => app.get(FleetJobsService).dispatch(
      world.ids.dev, world.projectId, { repoId: world.repoId, command: 'PHASE', feature: 'mission-demo', maxCostUsd: 5 },
      { phase: { missionId: mission.id, phaseId: 'phase-1', input } },
    ));
    await post(`/${mission.id}/stop`, world.tokens.dev).expect(200);
    expect(await db.fleetJob.findUniqueOrThrow({ where: { id: dispatched.job.id } }))
      .toMatchObject({ state: 'CANCELLED', cancelReason: 'mission stopped', cancelRequestedById: world.ids.dev });
  });

  it('a stop with a RUNNING phase job sends its runner a CANCEL', async () => {
    const runner = await enrollRunner(server(), world.tokens.root, 'mission-runner', { capabilities: { ...FLEET_CAPS, missions: true } });
    const sync = async (over: Partial<SyncRequest> = {}) => data<SyncResponse>(await request(server())
      .post('/api/fleet/runner/sync').set(auth(runner.apiKey)).send(syncBody(over)).expect(200));
    const mission = await running();
    const input: PhaseAssign = {
      branch: 'mission/demo', missionName: 'demo', number: 1, task: 'Do the next step', model: 'deepseek/model',
      timeoutSec: 3600, protectedPaths: ['.github/workflows/**'],
    };
    const dispatched = await withTestActor({ type: 'USER', id: world.ids.dev }, () => app.get(FleetJobsService).dispatch(
      world.ids.dev, world.projectId, { repoId: world.repoId, command: 'PHASE', feature: 'mission-demo', maxCostUsd: 5 },
      { phase: { missionId: mission.id, phaseId: 'phase-running', input } },
    ));
    const jobId = dispatched.job.id;
    const assign = (await sync({ freeSlots: 1 })).commands.find((command) => command.type === 'ASSIGN' && command.jobId === jobId);
    if (!assign) throw new Error('the runner got no ASSIGN');
    const { commandId, leaseEpoch } = assign;
    await sync({
      commandAcks: [{ commandId, leaseEpoch, result: 'ok' }],
      jobs: [{ jobId, leaseEpoch, events: [{ seq: 1, type: 'state', payload: { to: 'RUNNING' } }] }],
    });
    expect((await db.fleetJob.findUniqueOrThrow({ where: { id: jobId } })).state).toBe('RUNNING');

    await post(`/${mission.id}/stop`, world.tokens.dev).expect(200);

    const told = await sync({ jobs: [{ jobId, leaseEpoch, events: [] }] });
    expect(told.commands).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'CANCEL', jobId, leaseEpoch })]));
    expect(await db.fleetJob.findUniqueOrThrow({ where: { id: jobId } }))
      .toMatchObject({ state: 'RUNNING', cancelReason: 'mission stopped', cancelRequestedById: world.ids.dev });
  });

  it('takes one answer, from a person', async () => {
    const mission = await running();
    const { item } = await seedQuestion(mission.id);
    const path = `/${mission.id}/items/${item.id}/answer`;
    await post(path, agent.apiKey, { answer: 'The second' }).expect(403);
    expect(data<object>(await post(path, world.tokens.dev, { answer: 'The first' }).expect(200)))
      .toMatchObject({ answer: 'The first', answeredById: world.ids.dev });
    await post(path, world.tokens.dev, { answer: 'The third' }).expect(409);
    await post(`/${mission.id}/items/unknown/answer`, world.tokens.dev, { answer: 'x' }).expect(404);
    expect(data<{ items: object[]; phases: object[] }>(await get(`/${mission.id}`, world.tokens.dev).expect(200)))
      .toMatchObject({ phases: [{ number: 1, attempt: 1 }], items: [{ id: item.id, answer: 'The first' }] });

    await post(`/${mission.id}/stop`, world.tokens.dev).expect(200);
    const refused = await post(path, world.tokens.dev, { answer: 'late' }).expect(409);
    expect(refused.body.message).toBe('The mission is STOPPED; this action is not allowed');
  });

  it('refuses what cannot run before anything is written', async () => {
    await post('', world.tokens.dev, { ...body(), model: 'acp:claude' }).expect(400);
    await post('', world.tokens.dev, { ...body(), planPath: 'docs/missing.md' }).expect(422);
    await db.fleetRepo.update({ where: { id: world.repoId }, data: { provider: 'gitlab' } });
    try {
      const refused = await post('', world.tokens.dev, body()).expect(409);
      expect(refused.body.message).toBe('Missions work with GitHub repositories only for now');
    } finally {
      await db.fleetRepo.update({ where: { id: world.repoId }, data: { provider: 'github' } });
    }
    expect(await db.fleetMission.count()).toBe(0);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-4 (US-003): refuses a start whose mission branch already exists on the forge', async () => {
    const github = app.get(GitHubAppClient);
    vi.spyOn(github, 'findBranchHead').mockImplementation(async () => 'a-commit-of-somebody-else');

    const refused = await post('', world.tokens.dev, body()).expect(409);
    expect(refused.body.message).toBe(apiSentence('fleet', ['missions', 'branchExists', '409']));
    expect(github.findBranchHead).toHaveBeenCalledWith('read-only', 'acme', 'app', 'mission/demo');
    expect(await db.fleetMission.count()).toBe(0);
    expect(await db.approvalRequest.count()).toBe(0);
    expect(forgeReadOutsideTransaction.every(Boolean)).toBe(true);
  });

  it('returns overview fields on list and detail but not pause responses', async () => {
    const mission = await running();
    const phase = await db.fleetMissionPhase.create({ data: { missionId: mission.id, number: 1, attempt: 1, unverified: [] } });
    await db.fleetMissionItem.createMany({ data: [
      { missionId: mission.id, phaseId: phase.id, kind: 'question', text: 'Open question' },
      { missionId: mission.id, phaseId: phase.id, kind: 'needs_person', text: 'Open person item' },
      { missionId: mission.id, phaseId: phase.id, kind: 'question', text: 'Answered question', answer: 'yes', answeredById: world.ids.dev },
    ] });
    const stored = await db.fleetMission.findUniqueOrThrow({ where: { id: mission.id } });
    const repo = await db.fleetRepo.findUniqueOrThrow({ where: { id: world.repoId } });
    const listed = data<{ records: { id: string; createdAt: string; repository: string; openItems: number }[] }>(
      await get('', world.tokens.dev).expect(200),
    );
    expect(listed.records.find(({ id }) => id === mission.id)).toMatchObject({
      createdAt: stored.createdAt.toISOString(), repository: `${repo.owner}/${repo.name}`, openItems: 2,
    });
    const otherRepo = await db.fleetRepo.create({ data: {
      projectId: world.projectId, provider: 'github', owner: 'another-owner', name: 'different-repo',
      defaultBranch: 'main', createdById: world.ids.dev,
    } });
    const otherMission = await db.fleetMission.create({ data: {
      projectId: world.projectId, repoId: otherRepo.id, name: 'other-repo', branch: 'mission/other-repo',
      planPath: 'docs/plan.md', model: 'deepseek/model', costCapUsd: 5, protectedPaths: [],
      createdByType: 'USER', createdById: world.ids.dev,
    } });
    const twoRepoList = data<{ records: { id: string; repository: string }[] }>(await get('', world.tokens.dev).expect(200));
    expect(twoRepoList.records.find(({ id }) => id === otherMission.id)?.repository).toBe('another-owner/different-repo');
    expect(data<{ createdAt: string; repository: string; openItems: number; limitReached: 'budget' | 'max_phases' | null }>(
      await get(`/${mission.id}`, world.tokens.dev).expect(200),
    )).toMatchObject({
      createdAt: stored.createdAt.toISOString(), repository: `${repo.owner}/${repo.name}`, openItems: 2, limitReached: null,
    });
    const paused = data<Record<string, unknown>>(await post(`/${mission.id}/pause`, world.tokens.dev).expect(200));
    expect(paused).not.toHaveProperty('openItems');

    await db.fleetMission.update({ where: { id: mission.id }, data: { state: 'STOPPED' } });
    const stoppedPhase = await db.fleetMissionPhase.findFirstOrThrow({ where: { missionId: mission.id } });
    await db.fleetMissionItem.create({ data: {
      missionId: mission.id, phaseId: stoppedPhase.id, kind: 'question', text: 'Stopped open question',
    } });
    const stoppedList = data<{ records: { id: string; openItems: number }[] }>(await get('', world.tokens.dev).expect(200));
    expect(stoppedList.records.find(({ id }) => id === mission.id)).toMatchObject({ openItems: 0 });
  });

  it('US-001 AC-10: resume is refused with fleet.missions.limitReached at the cap, and the mission stays PAUSED', async () => {
    const mission = await running();
    await db.fleetMission.update({ where: { id: mission.id }, data: { state: 'PAUSED', stopReason: 'budget', costCapUsd: 3 } });
    await seedGreenPhase(mission.id);
    await seedJobCost(mission.id, 3);

    const refused = await post(`/${mission.id}/resume`, world.tokens.dev).expect(409);

    expect(refused.body.message).toBe(apiSentence('fleet', ['missions', 'limitReached', '409']));
    expect(await stateOf(mission.id)).toBe('PAUSED');
    expect(await db.fleetMission.findUniqueOrThrow({ where: { id: mission.id } }))
      .toMatchObject({ state: 'PAUSED', stopReason: 'budget' });
  });

  it('US-001 AC-11: the same resume answers RUNNING once the cap is above what the jobs have cost', async () => {
    const mission = await running();
    await db.fleetMission.update({ where: { id: mission.id }, data: { state: 'PAUSED', stopReason: 'budget', costCapUsd: 3 } });
    await seedGreenPhase(mission.id);
    await seedJobCost(mission.id, 3);
    await post(`/${mission.id}/resume`, world.tokens.dev).expect(409);

    await db.fleetMission.update({ where: { id: mission.id }, data: { costCapUsd: 10 } });

    expect(data<Mission>(await post(`/${mission.id}/resume`, world.tokens.dev).expect(200)).state).toBe('RUNNING');
    expect(await stateOf(mission.id)).toBe('RUNNING');
  });

  it('US-001 AC-12: resume is refused with fleet.missions.limitReached at the last allowed phase', async () => {
    const mission = await running();
    await db.fleetMission.update({ where: { id: mission.id }, data: { state: 'PAUSED', stopReason: 'max_phases', maxPhases: 1 } });
    await seedGreenPhase(mission.id);

    const refused = await post(`/${mission.id}/resume`, world.tokens.dev).expect(409);

    expect(refused.body.message).toBe(apiSentence('fleet', ['missions', 'limitReached', '409']));
    expect(await db.fleetMission.findUniqueOrThrow({ where: { id: mission.id } }))
      .toMatchObject({ state: 'PAUSED', stopReason: 'max_phases', maxPhases: 1 });
  });

  it('US-001 AC-13: the detail answers the limit the jobs reached, with their summed cost as the spend', async () => {
    const mission = await running();
    // The stored spend is behind the ledger: the jobs have cost the whole cap since it was written.
    await db.fleetMission.update({ where: { id: mission.id }, data: { state: 'PAUSED', stopReason: 'budget', costCapUsd: 3, spentUsd: 1 } });
    await seedGreenPhase(mission.id);
    await seedJobCost(mission.id, 3);

    const detail = data<{ limitReached: 'budget' | 'max_phases' | null; spentUsd: string }>(
      await get(`/${mission.id}`, world.tokens.dev).expect(200),
    );

    expect(detail).toMatchObject({ limitReached: 'budget', spentUsd: '3.0000' });
    // A read writes nothing: the stored spend is still the one the row held.
    expect((await db.fleetMission.findUniqueOrThrow({ where: { id: mission.id } })).spentUsd.toFixed(4)).toBe('1.0000');
  });

  it('keeps one live mission per repository', async () => {
    await start();
    await post('', world.tokens.dev, { ...body(), name: 'second' }).expect(409);
    expect(await db.fleetMission.count()).toBe(1);
    expect(await db.approvalRequest.count()).toBe(1);
  });

  it('when a policy asks an agent first, the approved create reads the forge outside the transaction', async () => {
    const policy = await seedWaitPolicy(db, 'fleet.mission.create', world.projectId);
    try {
      const pending = data<{ id: string; permissionKey: string }>(await post('', agent.apiKey, body()).expect(202));
      expect(pending.permissionKey).toBe('fleet.mission.create');
      expect(await db.fleetMission.count()).toBe(0);
      expect(data<{ status: string }>(await decide(pending.id, world.tokens.root).expect(200)).status).toBe('executed');
      expect(await db.fleetMission.findMany()).toMatchObject([{ state: 'PENDING', createdByType: 'AGENT', createdById: agent.id }]);
      expect(forgeReadOutsideTransaction.every(Boolean)).toBe(true);
      expect(forgeReadOutsideTransaction.length).toBeGreaterThan(0);
    } finally {
      await db.approvalPolicy.delete({ where: { id: policy.id } });
    }
  });
});

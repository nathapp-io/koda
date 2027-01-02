import type { NathApplication } from '@nathapp/nestjs-app';
import { FleetFlowTicker } from '../../../src/fleet/flows/fleet-flow.ticker';
import { FlowRetryService } from '../../../src/fleet/flows/flow-retry.service';
import { GitHubAppClient } from '../../../src/fleet/git-broker/github-app-client';
import { FleetJobsService } from '../../../src/fleet/jobs/fleet-jobs.service';
import type { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { seedFleetBase } from '../../helpers/fleet-fixtures';
import { bootHttpApp } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

/** Run: cd apps/api && bun run test:scoped test/integration/fleet/fleet-flow-retry.integration.spec.ts */
const describeDb = canRunDbTests() ? describe : describe.skip;
const SPEC_SHA = 'a'.repeat(40);
const PR_HEAD = 'b'.repeat(40);
const STEPS = ['SPEC_REVIEW', 'PLAN', 'PRD_REVIEW', 'RUN', 'REVIEW', 'RULE', 'FIX'] as const;
type Step = typeof STEPS[number];
const COMMAND: Record<Step, string> = { SPEC_REVIEW: 'AGENT', PLAN: 'PLAN', PRD_REVIEW: 'AGENT', RUN: 'RUN', REVIEW: 'REVIEW', RULE: 'AGENT', FIX: 'FIX' };

describeDb('retry of a flow\'s failed step (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let retry: FlowRetryService;
  let projectId: string;
  let repoId: string;
  let creatorId: string;
  let threadId: string;
  let github: GitHubAppClient;
  let specAtHead: string;
  let serial = 0;

  beforeAll(async () => {
    vi.stubEnv('FLEET_SWEEP_ENABLED', 'false');
    vi.stubEnv('OUTBOX_RELAY_ENABLED', 'false');
    vi.stubEnv('FLEET_THREADS_ENABLED', 'true');
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    ({ projectId, repoId, adminId: creatorId } = await seedFleetBase(db));
    const thread = await db.chatThread.create({ data: {
      projectId, repoId, title: 'retry', createdById: creatorId, backend: { kind: 'native', model: 'm1' }, skills: [],
      feature: 'flow', specPath: 'spec.md', baseRef: 'main',
      worktrees: { create: { repoId, feature: 'flow', baseRef: 'main', specPath: 'spec.md', publishedSha: SPEC_SHA, specPublished: true, writtenPaths: [] } },
    } });
    threadId = thread.id;
    github = app.get(GitHubAppClient);
    retry = app.get(FlowRetryService, { strict: false });
  }, 60_000);
  afterAll(async () => { try { await app?.close(); } finally { vi.unstubAllEnvs(); } });

  beforeEach(async () => {
    await db.outboxEvent.deleteMany();
    await db.fleetPrReview.deleteMany();
    await db.fleetJob.deleteMany();
    await db.fleetFlow.deleteMany();
    await db.threadWorktree.updateMany({ data: { publishedSha: SPEC_SHA } });
    specAtHead = '# Spec';
    vi.spyOn(github, 'mintReadOnlyToken').mockImplementation(async () => ({ token: 't', expiresAt: new Date() }));
    vi.spyOn(github, 'getBranchHead').mockImplementation(async () => PR_HEAD);
    vi.spyOn(github, 'getFile').mockImplementation(async (_t, _o, _n, _p, ref) => ({
      sha: 's', size: 1, content: Buffer.from(ref === SPEC_SHA ? '# Spec' : specAtHead),
    }));
    vi.spyOn(github, 'getPullRequest').mockImplementation(async () => ({ number: 7, state: 'open', merged: false, headSha: PR_HEAD }) as never);
  });
  afterEach(() => {
    for (const method of ['mintReadOnlyToken', 'getBranchHead', 'getFile', 'getPullRequest'] as const) vi.mocked(github[method]).mockRestore();
  });

  async function seed(step: Step, over: { flow?: Partial<Prisma.FleetFlowUncheckedCreateInput>; job?: Partial<Prisma.FleetJobUncheckedCreateInput> } = {}) {
    const name = `retry-${++serial}`;
    const flow = await db.fleetFlow.create({ data: {
      projectId, repoId, branch: `feat/${name}`, specSha: SPEC_SHA, setSha: SPEC_SHA, entry: 'NAX', state: 'STOPPED',
      stopReason: 'step_failed', stopDetail: 'it failed', endedAt: new Date(), approvalMode: 'REQUEST', approverId: creatorId,
      approvedAt: new Date(Date.now() - 600_000), reviewerRole: 'acp:claude', supervisorRole: 'native:fast', costCapUsd: '5',
      createdByType: 'USER', createdById: creatorId, ...over.flow,
      features: { create: { position: 0, feature: name, specPath: 'spec.md', state: 'STOPPED', currentStep: step, prNumber: ['REVIEW', 'RULE', 'FIX'].includes(step) ? 7 : null } },
    }, include: { features: true } });
    const base = { projectId, repoId, feature: name, profiles: [], selectorLabels: [], requestedById: creatorId, flowId: flow.id, flowFeatureId: flow.features[0].id };
    await db.fleetJob.create({ data: { ...base, ref: `feat/${name}`, command: 'PLAN', flowStep: 'PLAN', state: 'COMPLETED', maxCostUsd: '5', costSpentUsd: '1.25',
      resultBranch: `feat/${name}`, resultSha: PR_HEAD, queuedAt: new Date(Date.now() - 500_000), finishedAt: new Date(Date.now() - 400_000) } });
    // A review job is pinned to the commit it reviews; the others name the branch.
    const ref = step === 'SPEC_REVIEW' ? SPEC_SHA : step === 'PRD_REVIEW' ? PR_HEAD : `feat/${name}`;
    const job = await db.fleetJob.create({ data: { ...base, ref, command: COMMAND[step], flowStep: step, state: 'FAILED', stateReason: 'it failed',
      maxCostUsd: '3.75', costSpentUsd: '0.5', leaseEpoch: 1,
      ...(COMMAND[step] === 'AGENT' ? { agentInput: { name: 'explore', task: 't' } } : {}),
      queuedAt: new Date(Date.now() - 300_000), finishedAt: new Date(Date.now() - 200_000), ...over.job } });
    if (step === 'FIX') await db.fleetPrReview.create({ data: { repoId, prNumber: 7, headSha: PR_HEAD, outcome: 'dispatched' } });
    return { flow, job };
  }
  /** Presses Retry on the stop that is there now, or on an older one a stale page still shows. */
  const press = async (flowId: string, jobId: string, stoppedAt?: string) => {
    const at = stoppedAt ?? (await flowRow(flowId)).endedAt?.toISOString() ?? '';
    return withTestActor({ type: 'USER', id: creatorId }, () => retry.retry(projectId, flowId, { jobId, stoppedAt: at }, { type: 'USER', id: creatorId }));
  };
  const tick = () => app.get(FleetFlowTicker, { strict: false }).tick(new Date());
  const flowRow = (id: string) => db.fleetFlow.findUniqueOrThrow({ where: { id }, include: { features: true } });
  const jobRow = (id: string) => db.fleetJob.findUniqueOrThrow({ where: { id } });
  const refused = (prefix: string, status = 409) => ({ status, response: { prefix } });
  const fail = (id: string, cost: string) =>
    db.fleetJob.update({ where: { id }, data: { state: 'FAILED', stateReason: 'it failed', costSpentUsd: cost, finishedAt: new Date() } });

  it.each([['REVIEW', 'IN_PROGRESS'], ['FIX', 'IN_PROGRESS'], ['PRD_REVIEW', 'VERIFIED']] as const)('a retried %s leaves a ticket whose work was stopped %s', async (step, status) => {
    const { flow, job } = await seed(step);
    await db.project.update({ where: { id: projectId }, data: { key: 'FLOW' } });
    const ticket = await db.ticket.create({ data: { projectId, number: 900 + ++serial, type: 'TASK', title: 'stopped', status: 'VERIFIED' } });
    if (step !== 'PRD_REVIEW') {
      await db.fleetJob.create({ data: { projectId, repoId, feature: flow.features[0].feature, profiles: [], selectorLabels: [], requestedById: creatorId, flowId: flow.id,
        flowFeatureId: flow.features[0].id, ref: flow.branch, command: 'RUN', flowStep: 'RUN', state: 'COMPLETED', maxCostUsd: '1', queuedAt: new Date(Date.now() - 350_000),
        finishedAt: new Date(Date.now() - 320_000), tickets: { create: { ticketId: ticket.id } } } });
    }
    await press(flow.id, job.id);
    expect((await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe(status);
  });

  it.each(STEPS)('runs a failed %s again in its flow, and the tick waits for it', async (step) => {
    const { flow, job } = await seed(step);

    expect(await press(flow.id, job.id)).toMatchObject({ id: flow.id, state: 'RUNNING', stopReason: null });
    await tick();

    expect(await flowRow(flow.id)).toMatchObject({
      state: 'RUNNING', stopReason: null, stopDetail: null, endedAt: null, features: [{ state: 'RUNNING', currentStep: step }],
    });
    const after = await jobRow(job.id);
    expect(after).toMatchObject({ state: 'QUEUED', flowId: flow.id, flowFeatureId: flow.features[0].id, flowStep: step, cancelRequestedAt: null });
    // 5 of cap, less 1.25 for the plan and 0.5 for the failed attempt.
    expect([after.maxCostUsd, after.costCarriedUsd].map(Number)).toEqual([3.25, 0.5]);
    // The step's elapsed time is counted from here.
    expect(after.queuedAt.getTime()).toBeGreaterThan(job.finishedAt?.getTime() ?? Infinity);
    expect(await db.fleetJob.count({ where: { flowId: flow.id } })).toBe(2);
    expect(await db.fleetActivity.findFirst({ where: { entityId: flow.id, action: 'flow.retried' } }))
      .toMatchObject({ actorId: creatorId, payload: { flowId: flow.id, step, jobId: job.id } });
  });

  it('completes the flow when the retried FIX ends ready', async () => {
    const { flow, job } = await seed('FIX');
    await press(flow.id, job.id);
    await db.fleetJob.update({ where: { id: job.id }, data: { state: 'COMPLETED', finishedAt: new Date(), fixReady: { markedReady: true } } });
    await tick();
    await tick();
    expect(await flowRow(flow.id)).toMatchObject({ state: 'COMPLETED' });
  });

  it('gives each try what is left of the cap, and refuses when nothing is', async () => {
    const { flow, job } = await seed('RUN');
    await press(flow.id, job.id);
    await fail(job.id, '2');
    await tick();
    await press(flow.id, job.id);
    expect(Number((await jobRow(job.id)).maxCostUsd)).toBe(1.25);
    await fail(job.id, '1.25');
    await tick();
    await expect(press(flow.id, job.id)).rejects.toMatchObject(refused('fleet.flows.retryCapSpent'));
  });

  it('two retries at once start one attempt', async () => {
    const { flow, job } = await seed('RUN');
    const results = await Promise.allSettled([press(flow.id, job.id), press(flow.id, job.id)]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    // Not "start it again": the other press did what this one asked for.
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: refused('fleet.flows.retryStale') });
    expect(await jobRow(job.id)).toMatchObject({ state: 'QUEUED', leaseEpoch: 2 });
  });

  it('a tick at the same moment neither cancels the job nor stops the flow', async () => {
    for (let round = 0; round < 20; round += 1) {
      const { flow, job } = await seed('RUN');
      await Promise.all([press(flow.id, job.id), tick(), tick()]);
      await tick();
      expect((await flowRow(flow.id)).state).toBe('RUNNING');
      expect(await jobRow(job.id)).toMatchObject({ state: 'QUEUED', cancelRequestedAt: null });
      await db.fleetJob.deleteMany();
      await db.fleetFlow.deleteMany();
    }
  });

  it('refuses while another flow of the thread, or of the branch, is live', async () => {
    const { flow, job } = await seed('RUN', { flow: { threadId, entry: 'THREAD' } });
    const other = await seed('RUN', { flow: { threadId, entry: 'THREAD', state: 'RUNNING', stopReason: null } });
    await expect(press(flow.id, job.id)).rejects.toMatchObject({ ...refused('fleet.flows.threadBusy'), response: { args: { flowId: other.flow.id } } });

    const mine = await seed('RUN');
    const same = await seed('RUN', { flow: { branch: mine.flow.branch, state: 'RUNNING', stopReason: null } });
    await expect(press(mine.flow.id, mine.job.id)).rejects.toMatchObject({ ...refused('fleet.flows.branchBusy'), response: { args: { flowId: same.flow.id } } });
  });

  it.each(['SPEC_REVIEW', 'PLAN'] as const)('%s of a thread flow is refused once another spec is published', async (step) => {
    const { flow, job } = await seed(step, { flow: { threadId, entry: 'THREAD' } });
    await db.threadWorktree.updateMany({ data: { publishedSha: 'c'.repeat(40) } });
    await expect(press(flow.id, job.id)).rejects.toMatchObject(refused('fleet.flows.retrySpecChanged'));
    await db.threadWorktree.updateMany({ data: { publishedSha: SPEC_SHA } });
    await expect(press(flow.id, job.id)).resolves.toMatchObject({ state: 'RUNNING' });
    const notes = await db.outboxEvent.findMany({ where: { type: 'fleet_thread_outcome' } });
    expect(notes.map(({ eventId, payload }) => [eventId, JSON.parse(payload).note, JSON.parse(payload).wake])).toEqual([
      [`${flow.id}:retried:${job.id}:2`, `Flow ${flow.id} (${flow.features[0].feature}): step ${step} is being tried again, job ${job.id}.`, false],
    ]);
  });

  it('refuses after the job was requeued on its own from the job page', async () => {
    const { flow, job } = await seed('RUN');
    await withTestActor({ type: 'USER', id: creatorId }, () => app.get(FleetJobsService, { strict: false }).requeue(creatorId, projectId, job.id));
    expect(await jobRow(job.id)).toMatchObject({ flowId: null });
    await expect(press(flow.id, job.id)).rejects.toMatchObject(refused('fleet.flows.retryStale'));
  });

  it('a press on an earlier failure does not retry a later one nobody has seen', async () => {
    const { flow, job } = await seed('RUN');
    const first = (await flowRow(flow.id)).endedAt?.toISOString() ?? '';
    await press(flow.id, job.id);
    await fail(job.id, '0.1');
    await tick();
    await expect(press(flow.id, job.id, first)).rejects.toMatchObject(refused('fleet.flows.retryStale'));
    expect(await flowRow(flow.id)).toMatchObject({ state: 'STOPPED' });
    await expect(press(flow.id, job.id)).resolves.toMatchObject({ state: 'RUNNING' });
  });

  it('a refused retry changes nothing', async () => {
    const { flow, job } = await seed('RUN');
    specAtHead = '# Other';
    const before = [await flowRow(flow.id), await jobRow(job.id)];
    await expect(press(flow.id, job.id)).rejects.toMatchObject(refused('fleet.flows.retrySpecChanged'));
    await expect(press(flow.id, 'another-job')).rejects.toMatchObject(refused('fleet.flows.retryStale'));
    expect([await flowRow(flow.id), await jobRow(job.id)]).toEqual(before);
    expect(await db.outboxEvent.count()).toBe(0);
  });

  it('another active job of the feature is named, and nothing changes', async () => {
    const { flow, job } = await seed('RUN');
    const active = await db.fleetJob.create({ data: { projectId, repoId, feature: job.feature, ref: job.ref, command: 'RUN', profiles: [], selectorLabels: [], requestedById: creatorId, state: 'QUEUED', maxCostUsd: '1' } });
    await expect(press(flow.id, job.id)).rejects.toMatchObject({ status: 409, response: { args: { activeJobId: active.id } } });
    expect(await flowRow(flow.id)).toMatchObject({ state: 'STOPPED', features: [{ state: 'STOPPED' }] });
  });

  it('refuses when the flow\'s creator may no longer dispatch', async () => {
    const { flow, job } = await seed('RUN', { flow: { createdById: 'gone' } });
    await expect(press(flow.id, job.id)).rejects.toMatchObject(refused('fleet.flows.retryCreator'));
  });

  it('answers 404 for a flow of another project', async () => {
    const { flow, job } = await seed('RUN');
    await expect(withTestActor({ type: 'USER', id: creatorId }, () => retry.retry('other', flow.id, { jobId: job.id, stoppedAt: '' }, { type: 'USER', id: creatorId })))
      .rejects.toMatchObject({ status: 404 });
  });

  it('a second failure is reported on its own', async () => {
    const { flow, job } = await seed('RUN', { flow: { threadId, entry: 'THREAD' } });
    await press(flow.id, job.id);
    await fail(job.id, '0');
    await tick();
    const { leaseEpoch } = await jobRow(job.id);
    expect(await flowRow(flow.id)).toMatchObject({ state: 'STOPPED', stopReason: 'step_failed' });
    const ids = (await db.outboxEvent.findMany({ where: { eventId: { startsWith: `${flow.id}:stopped` } } })).map(({ type, eventId }) => `${type} ${eventId}`);
    expect(ids.sort()).toEqual(['fleet_flow_stopped', 'fleet_thread_outcome'].map((type) => `${type} ${flow.id}:stopped:${job.id}:${leaseEpoch}`));
    expect(leaseEpoch).toBeGreaterThan(job.leaseEpoch);
  });
});

/**
 * attention-resolved-failures US-001: the unresolved-failure rule on Postgres — one job is answered only while it is
 * the newest attempt of its attempt key, its pull request is still open and nobody dismissed it.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/attention-failures.integration.spec.ts
 */
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { createTestPrismaClient } from '../../helpers/test-prisma';
import { findAttentionFailureIds } from '../../../src/fleet/jobs/attention-failures.query';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface ProjectFixture {
  projectId: string;
  repoId: string;
  otherRepoId: string;
}

interface JobOverrides {
  id?: string;
  feature?: string;
  command?: string;
  state?: string;
  repoId?: string;
  queuedAt?: Date;
  finishedAt?: Date;
  flowStep?: string;
  agentInput?: { name: string; task: string };
  prState?: string;
  attentionDismissedAt?: Date;
}

describeIntegration('findAttentionFailureIds (PG)', () => {
  const prisma = createTestPrismaClient();
  let userId: string;
  let seq = 0;

  beforeAll(async () => {
    await resetDb();
    const user = await prisma.user.create({ data: { email: 'attention@koda.test', passwordHash: 'x' } });
    userId = user.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  /** A project of its own with two repositories, so no test's answer can see another test's jobs. */
  async function newProject(): Promise<ProjectFixture> {
    const n = ++seq;
    const project = await prisma.project.create({
      data: { name: `Attention ${n}`, slug: `attention-${n}`, key: `AT${n}` },
    });
    const [first, second] = await Promise.all(['app', 'other'].map((name) => prisma.fleetRepo.create({
      data: {
        projectId: project.id, provider: 'github', owner: `acme-${n}`, name, defaultBranch: 'main',
        githubInstallationId: BigInt(n), createdById: userId,
      },
      select: { id: true },
    })));
    return { projectId: project.id, repoId: first.id, otherRepoId: second.id };
  }

  async function addRepo(projectId: string, owner: string): Promise<string> {
    const repo = await prisma.fleetRepo.create({
      data: { projectId, provider: 'github', owner, name: 'app', defaultBranch: 'main', createdById: userId },
      select: { id: true },
    });
    return repo.id;
  }

  async function seedJob(f: ProjectFixture, over: JobOverrides = {}): Promise<string> {
    const row = await prisma.fleetJob.create({
      data: {
        ...(over.id ? { id: over.id } : {}),
        projectId: f.projectId, repoId: over.repoId ?? f.repoId, ref: 'main',
        command: over.command ?? 'RUN', feature: over.feature ?? `feature-${++seq}`,
        profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600, selectorLabels: [],
        pinnedRunnerId: null, requestedById: userId, state: over.state ?? 'FAILED',
        ...(over.queuedAt ? { queuedAt: over.queuedAt } : {}),
        ...(over.finishedAt ? { finishedAt: over.finishedAt } : {}),
        ...(over.flowStep ? { flowStep: over.flowStep } : {}),
        ...(over.agentInput ? { agentInput: over.agentInput } : {}),
        ...(over.prState ? { prState: over.prState } : {}),
        ...(over.attentionDismissedAt ? { attentionDismissedAt: over.attentionDismissedAt } : {}),
      },
      select: { id: true },
    });
    return row.id;
  }

  /** The jobs of one project, as the caller scopes it. */
  const idsOf = (f: ProjectFixture): Promise<string[]> =>
    findAttentionFailureIds(prisma, { projectIds: [f.projectId] });

  const at = (minutes: number): Date => new Date(Date.UTC(2026, 9, 1, 12, minutes, 0));

  it('AC-1: answers the FAILED, ESCALATED and CRASHED jobs of the project and no other state', async () => {
    const f = await newProject();
    const failed = await seedJob(f, { state: 'FAILED' });
    const escalated = await seedJob(f, { state: 'ESCALATED' });
    const crashed = await seedJob(f, { state: 'CRASHED' });
    await seedJob(f, { state: 'COMPLETED' });
    await seedJob(f, { state: 'CANCELLED' });

    expect((await idsOf(f)).sort()).toEqual([crashed, escalated, failed].sort());
  });

  it('AC-2: hides a FAILED job a later COMPLETED job of the same attempt key followed', async () => {
    const f = await newProject();
    await seedJob(f, { feature: 'same-attempt', state: 'FAILED', queuedAt: at(0), finishedAt: at(1) });
    await seedJob(f, { feature: 'same-attempt', state: 'COMPLETED', queuedAt: at(2), finishedAt: at(3) });

    expect(await idsOf(f)).toEqual([]);
  });

  it('AC-3: compares a job without finishedAt by its queuedAt', async () => {
    const f = await newProject();
    await seedJob(f, { feature: 'unfinished', state: 'FAILED', queuedAt: at(0), finishedAt: at(1) });
    const second = await seedJob(f, { feature: 'unfinished', state: 'FAILED', queuedAt: at(2) });

    expect(await idsOf(f)).toEqual([second]);
  });

  it('AC-4: breaks a tie on the end time by the greater id', async () => {
    const f = await newProject();
    await seedJob(f, { id: 'attention-4-a', feature: 'tie', state: 'FAILED', queuedAt: at(0), finishedAt: at(1) });
    await seedJob(f, { id: 'attention-4-b', feature: 'tie', state: 'FAILED', queuedAt: at(0), finishedAt: at(1) });

    expect(await idsOf(f)).toEqual(['attention-4-b']);
  });

  it('AC-5: hides a FAILED job while a newer attempt of the same key is active', async () => {
    const f = await newProject();
    await seedJob(f, { feature: 'active', state: 'FAILED', queuedAt: at(0), finishedAt: at(1) });
    await seedJob(f, { feature: 'active', state: 'QUEUED', queuedAt: at(2) });

    expect(await idsOf(f)).toEqual([]);
  });

  it('AC-6: a CANCELLED job is never newer', async () => {
    const f = await newProject();
    const failed = await seedJob(f, { feature: 'cancelled', state: 'FAILED', queuedAt: at(0), finishedAt: at(1) });
    await seedJob(f, { feature: 'cancelled', state: 'CANCELLED', queuedAt: at(2), finishedAt: at(3) });

    expect(await idsOf(f)).toEqual([failed]);
  });

  it('AC-7: an attempt key includes the command and the repository', async () => {
    const f = await newProject();
    const thirdRepoId = await addRepo(f.projectId, 'acme-third');
    const failedPlan = await seedJob(f, { feature: 'plan-shared', command: 'PLAN', state: 'FAILED', queuedAt: at(0), finishedAt: at(1) });
    await seedJob(f, { feature: 'plan-shared', command: 'RUN', state: 'COMPLETED', queuedAt: at(2), finishedAt: at(3) });
    const otherFailedPlan = await seedJob(f, { repoId: f.otherRepoId, feature: 'plan-shared', command: 'PLAN', state: 'FAILED', queuedAt: at(0), finishedAt: at(1) });
    await seedJob(f, { repoId: thirdRepoId, feature: 'plan-shared', command: 'PLAN', state: 'COMPLETED', queuedAt: at(2), finishedAt: at(3) });

    expect((await idsOf(f)).sort()).toEqual([failedPlan, otherFailedPlan].sort());
  });

  it('AC-8: an AGENT attempt key includes its flow step', async () => {
    const f = await newProject();
    const specReview = await seedJob(f, {
      feature: 'agent-flow', command: 'AGENT', flowStep: 'SPEC_REVIEW', agentInput: { name: 'review', task: 't' },
      state: 'FAILED', queuedAt: at(0), finishedAt: at(1),
    });
    await seedJob(f, {
      feature: 'agent-flow', command: 'AGENT', flowStep: 'PRD_REVIEW', agentInput: { name: 'review', task: 't' },
      state: 'FAILED', queuedAt: at(2), finishedAt: at(3),
    });
    await seedJob(f, {
      feature: 'agent-flow', command: 'AGENT', flowStep: 'PRD_REVIEW', agentInput: { name: 'review', task: 't' },
      state: 'COMPLETED', queuedAt: at(4), finishedAt: at(5),
    });

    expect(await idsOf(f)).toEqual([specReview]);
  });

  it('AC-9: an AGENT job without a flow step is keyed by its agent name', async () => {
    const f = await newProject();
    const explore = await seedJob(f, {
      feature: 'agent-name', command: 'AGENT', agentInput: { name: 'explore', task: 't' },
      state: 'FAILED', queuedAt: at(0), finishedAt: at(1),
    });
    await seedJob(f, {
      feature: 'agent-name', command: 'AGENT', agentInput: { name: 'general', task: 't' },
      state: 'COMPLETED', queuedAt: at(2), finishedAt: at(3),
    });

    expect(await idsOf(f)).toEqual([explore]);
  });

  it('AC-10: a non-AGENT attempt key ignores the flow step', async () => {
    const f = await newProject();
    await seedJob(f, { feature: 'run-step', command: 'RUN', flowStep: 'SPEC_REVIEW', state: 'FAILED', queuedAt: at(0), finishedAt: at(1) });
    await seedJob(f, { feature: 'run-step', command: 'RUN', state: 'COMPLETED', queuedAt: at(2), finishedAt: at(3) });

    expect(await idsOf(f)).toEqual([]);
  });

  it('AC-11: a requeued job that completed after the failure supersedes it', async () => {
    const f = await newProject();
    await seedJob(f, { feature: 'requeued', state: 'COMPLETED', queuedAt: at(0), finishedAt: at(3) });
    await seedJob(f, { feature: 'requeued', state: 'FAILED', queuedAt: at(1), finishedAt: at(2) });

    expect(await idsOf(f)).toEqual([]);
  });

  it('AC-12: a merged or closed pull request resolves the failure', async () => {
    const f = await newProject();
    await seedJob(f, { prState: 'merged' });
    await seedJob(f, { prState: 'closed' });
    const open = await seedJob(f, { prState: 'open' });
    const unknown = await seedJob(f);

    expect((await idsOf(f)).sort()).toEqual([open, unknown].sort());
  });

  it('AC-13: dismissal and pull request state apply to the job itself, never to the comparison', async () => {
    const f = await newProject();
    // The newer failure of the first feature is dismissed; the older one is still superseded by it.
    await seedJob(f, { feature: 'dismissed', state: 'FAILED', queuedAt: at(0), finishedAt: at(1) });
    await seedJob(f, { feature: 'dismissed', state: 'FAILED', queuedAt: at(2), finishedAt: at(3), attentionDismissedAt: at(4) });
    // The newer failure of the second feature merged its pull request; the older one is still superseded by it.
    await seedJob(f, { feature: 'merged', state: 'FAILED', queuedAt: at(0), finishedAt: at(1) });
    await seedJob(f, { feature: 'merged', state: 'FAILED', queuedAt: at(2), finishedAt: at(3), prState: 'merged' });

    expect(await idsOf(f)).toEqual([]);
  });

  it('AC-14: finishedSince keeps the jobs that ended at or after it and the jobs without a finish time', async () => {
    const f = await newProject();
    const after = await seedJob(f, { state: 'FAILED', queuedAt: at(0), finishedAt: at(6) });
    await seedJob(f, { state: 'FAILED', queuedAt: at(0), finishedAt: at(4) });
    const unfinished = await seedJob(f, { state: 'FAILED', queuedAt: at(1) });

    const found = await findAttentionFailureIds(prisma, { projectIds: [f.projectId], finishedSince: at(5) });

    expect(found.sort()).toEqual([after, unfinished].sort());
  });

  it('AC-15: an empty project list answers no ids', async () => {
    const f = await newProject();
    await seedJob(f, { state: 'FAILED' });

    await expect(findAttentionFailureIds(prisma, { projectIds: [] })).resolves.toEqual([]);
  });
});

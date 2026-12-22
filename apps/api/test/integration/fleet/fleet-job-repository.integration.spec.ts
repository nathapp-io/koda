import { canRunDbTests } from '../../helpers/test-environment';
/**
 * Fleet S1 slice 2 — job repository on PG: CAS assignment, the active-job error,
 * event sequencing, command lifecycle, row locks.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/fleet-job-repository.integration.spec.ts
 */
import { PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaService } from '@nathapp/nestjs-prisma';
import type { HandoffRecordFile } from '@nathapp/fleet-protocol';
import { resetDb } from '../../helpers/reset-db';
import { PrismaFleetJobRepository } from '../../../src/fleet/jobs/prisma-fleet-job.repository';
import { DuplicateActiveJobError, NewFleetJob } from '../../../src/fleet/jobs/domain/fleet-job.domain';
import { createTestPrismaClient } from '../../helpers/test-prisma';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const bind = (client: unknown) => new PrismaFleetJobRepository({ client } as unknown as PrismaService<PrismaClient>);

/** US-003: the record a handoff RUN carries. */
const handoffRecord: HandoffRecordFile[] = [
  { runId: 'run-1', file: 'result.json', mtimeMs: 1_700_000_000_000, content: '{"schemaVersion":1}' },
  { runId: 'run-1', file: 'ledger.md', mtimeMs: 1_700_000_000_000, content: '# ledger' },
];

describeIntegration('PrismaFleetJobRepository (PG)', () => {
  const prisma = createTestPrismaClient();
  const repo = bind(prisma);
  let base: Omit<NewFleetJob, 'feature'>;
  let runnerId: string;
  let userId: string;
  let projectId: string;
  let gitlabRepoWithCredentialId: string;
  let gitlabRepoWithoutCredentialId: string;

  beforeAll(async () => {
    await resetDb();
    const user = await prisma.user.create({ data: { email: 'u@koda.test', passwordHash: 'x' } });
    userId = user.id;
    const project = await prisma.project.create({ data: { name: 'P', slug: 'p', key: 'P' } });
    projectId = project.id;
    const fleetRepo = await prisma.fleetRepo.create({
      data: { projectId: project.id, provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', githubInstallationId: BigInt(7), createdById: user.id },
    });
    const runner = await prisma.runner.create({
      data: {
        name: 'r1', apiKeyHash: 'h1', os: 'linux', arch: 'x64', labels: ['linux'], capabilities: { executors: ['host'] },
        daemonVersion: '0.1.0', protocolVersion: 1, bootId: 'boot-1', lastSeenAt: new Date(), createdById: user.id,
      },
    });
    runnerId = runner.id;
    const gitlabWithCredential = await prisma.fleetRepo.create({
      data: { projectId, provider: 'gitlab', owner: 'group', name: 'with-credential', host: 'https://gitlab.example.com', defaultBranch: 'main', createdById: userId },
    });
    gitlabRepoWithCredentialId = gitlabWithCredential.id;
    await prisma.fleetRepoGitlabCredential.create({
      data: {
        repoId: gitlabWithCredential.id, gitlabProjectId: 42, encryptedReadToken: 'encrypted-read', encryptedWriteToken: 'encrypted-write',
        readTokenUserId: 10, readTokenUsername: 'read-bot', writeTokenUserId: 77, writeTokenUsername: 'koda-bot', writeTokenIsBot: true,
      },
    });
    const gitlabWithoutCredential = await prisma.fleetRepo.create({
      data: { projectId, provider: 'gitlab', owner: 'group', name: 'without-credential', host: 'https://gitlab.example.com', defaultBranch: 'main', createdById: userId },
    });
    gitlabRepoWithoutCredentialId = gitlabWithoutCredential.id;
    base = {
      projectId: project.id, repoId: fleetRepo.id, ref: 'main', command: 'RUN', planFrom: null, profiles: ['fast'],
      maxCostUsd: '5.25', bashMode: 'raw', approvalTimeoutSec: 600, selectorLabels: [], pinnedRunnerId: null, requestedById: user.id,
    };
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('US-002 AC-1: recordRunnerSync returns the runner enabled snapshot', async () => {
    await prisma.runner.update({ where: { id: runnerId }, data: { enabled: false } });
    try {
      await expect(repo.recordRunnerSync(runnerId, {
        now: new Date(), bootId: 'boot-2', daemonVersion: '0.1.0', protocolVersion: 1,
      })).resolves.toEqual({ previousBootId: 'boot-1', enabled: false, capabilities: { executors: ['host'] } });
    } finally {
      await prisma.runner.update({ where: { id: runnerId }, data: { enabled: true, bootId: 'boot-1' } });
    }
  });

  it('AC-9: findRepo projects only the GitLab write-user identity, never encrypted tokens', async () => {
    const found = await repo.findRepo(gitlabRepoWithCredentialId);
    expect(found?.gitlabWriteUser).toEqual({ id: 77, username: 'koda-bot' });
    expect(found).not.toHaveProperty('encryptedReadToken');
    expect(found).not.toHaveProperty('encryptedWriteToken');
  });

  it('AC-10: findRepo returns a null GitLab write user for GitHub', async () => {
    await expect(repo.findRepo(base.repoId)).resolves.toEqual(expect.objectContaining({ gitlabWriteUser: null }));
  });

  it('AC-11: findRepo returns a null GitLab write user without credentials', async () => {
    await expect(repo.findRepo(gitlabRepoWithoutCredentialId)).resolves.toEqual(expect.objectContaining({ gitlabWriteUser: null }));
  });

  it('creates a job with decimal strings and refuses an active duplicate', async () => {
    const job = await repo.createJob({ ...base, feature: 'dup' });
    expect(job).toEqual(expect.objectContaining({ state: 'QUEUED', leaseEpoch: 0, maxCostUsd: '5.25', costSpentUsd: '0' }));
    await expect(repo.createJob({ ...base, feature: 'dup' })).rejects.toBeInstanceOf(DuplicateActiveJobError);
    await expect(repo.findActiveJobId(base.repoId, 'dup')).resolves.toBe(job.id);
  });

  it('stores, replaces and clears postRun (S2b (j) D428, D436)', async () => {
    const job = await repo.createJob({ ...base, feature: 'post-run' });
    expect(job.postRun).toBeNull();
    const first = await repo.update(job.id, { postRun: { acceptance: 'running' } });
    expect(first.postRun).toEqual({ acceptance: 'running' });
    const second = await repo.update(job.id, { postRun: { acceptance: 'passed', regression: 'running' } });
    expect(second.postRun).toEqual({ acceptance: 'passed', regression: 'running' });
    const untouched = await repo.update(job.id, { currentPhase: 'x' });
    expect(untouched.postRun).toEqual({ acceptance: 'passed', regression: 'running' });
    const cleared = await repo.update(job.id, { postRun: null });
    expect(cleared.postRun).toBeNull();
  });

  it('AC-13 stores, reads and clears workflow JSON', async () => {
    const job = await repo.createJob({ ...base, feature: 'workflow-json' });
    const workflow = { runId: 'run-1', outcome: 'draft' as const, workflowPassed: true, reasons: ['reason'], openItems: [] };
    expect((await repo.update(job.id, { workflow })).workflow).toEqual(workflow);
    expect((await repo.update(job.id, { workflow: null })).workflow).toBeNull();
  });

  it('US-001: stores the pull request and dismissal columns through the job patch', async () => {
    const job = await repo.createJob({ ...base, feature: 'attention-columns' });
    expect(job).toEqual(expect.objectContaining({
      prState: null, prRefreshedAt: null, attentionDismissedAt: null, attentionDismissedById: null, attentionDismissedByType: null,
    }));
    const at = new Date('2026-10-01T12:00:00.000Z');
    const patched = await repo.update(job.id, {
      prState: 'open', prRefreshedAt: at, attentionDismissedAt: at, attentionDismissedById: userId, attentionDismissedByType: 'USER',
    });
    expect(patched).toEqual(expect.objectContaining({
      prState: 'open', prRefreshedAt: at, attentionDismissedAt: at, attentionDismissedById: userId, attentionDismissedByType: 'USER',
    }));
    expect(await repo.findById(job.id)).toEqual(expect.objectContaining({ prState: 'open', attentionDismissedAt: at }));
  });

  it('US-003 AC-9: stores the handoff record on a job and reads it back', async () => {
    const job = await repo.createJob({ ...base, feature: 'handoff-job', handoff: handoffRecord });
    expect((await repo.findById(job.id))?.handoff).toEqual(handoffRecord);
  });

  it('US-003 AC-10: leaves the handoff record empty for a job without one', async () => {
    const job = await repo.createJob({ ...base, feature: 'no-handoff-job' });
    expect((await repo.findById(job.id))?.handoff).toBeNull();
  });

  it('assigns with compare-and-set: two racing assignments, one winner, epoch moves once', async () => {
    const job = await repo.createJob({ ...base, feature: 'race' });
    const now = new Date('2026-10-01T12:34:56.789Z');
    const results = await Promise.all([
      bind(createTestPrismaClient()).casAssign(job.id, runnerId, 'boot-1', now),
      bind(createTestPrismaClient()).casAssign(job.id, runnerId, 'boot-1', now),
    ]);
    expect(results.filter((r) => r === 1)).toHaveLength(1);
    expect(results.filter((r) => r === null)).toHaveLength(1);
    const after = await repo.findById(job.id);
    expect(after).toEqual(expect.objectContaining({ state: 'ASSIGNED', runnerId, runnerBootId: 'boot-1', leaseEpoch: 1, ackedRunnerSeq: 0, assignedAt: now }));
  });

  it('numbers the timeline and finds runner events by (epoch, runnerSeq)', async () => {
    const job = await repo.createJob({ ...base, feature: 'events' });
    await repo.appendEvent(job.id, { leaseEpoch: 1, runnerSeq: null, type: 'state', payload: { to: 'ASSIGNED' } });
    await repo.appendEvent(job.id, { leaseEpoch: 1, runnerSeq: 2, type: 'log', payload: { text: 'b' } });
    await repo.appendEvent(job.id, { leaseEpoch: 1, runnerSeq: 1, type: 'log', payload: { text: 'a' } });
    const page = await repo.findEventPage(job.id, { current: 1, size: 10 });
    expect(page.records.map((e) => [e.seq, e.runnerSeq])).toEqual([[1, null], [2, 2], [3, 1]]);
    expect((await repo.findRunnerEvents(job.id, 1, [1, 5])).map((e) => e.runnerSeq)).toEqual([1]);
    expect((await repo.findRunnerEventsAfter(job.id, 1, 1)).map((e) => e.runnerSeq)).toEqual([2]);
    expect((await repo.findById(job.id))?.eventSeq).toBe(3);
  });

  it('returns pending commands until acked, and withdraws all but ABANDON', async () => {
    const job = await repo.createJob({ ...base, feature: 'cmds' });
    const assign = await repo.createCommand({ runnerId, jobId: job.id, type: 'ASSIGN', leaseEpoch: 1, payload: { a: 1 } });
    await repo.createCommand({ runnerId, jobId: job.id, type: 'ABANDON', leaseEpoch: 0, payload: { reason: 'stale_lease' } });
    await repo.markDelivered([assign.id], new Date());
    expect((await repo.findPendingCommands(runnerId)).map((c) => c.type).sort()).toEqual(['ABANDON', 'ASSIGN']);
    expect(await repo.withdrawPendingCommands(job.id, new Date())).toBe(1);
    expect((await repo.findPendingCommands(runnerId)).map((c) => c.type)).toEqual(['ABANDON']);
    expect((await repo.findCommand(assign.id))?.ackResult).toBe('withdrawn');
  });

  it('withdraws only the given command types when asked (plan D263)', async () => {
    const job = await repo.createJob({ ...base, feature: 'withdraw-types' });
    await repo.createCommand({ runnerId, jobId: job.id, type: 'CANCEL', leaseEpoch: 1, payload: {} });
    await repo.createCommand({ runnerId, jobId: job.id, type: 'APPROVAL_ANSWER', leaseEpoch: 1, payload: { approvalId: 'a', naxAskId: 'ask-1', choice: 'deny' } });
    expect(await repo.withdrawPendingCommands(job.id, new Date(), { types: ['APPROVAL_ANSWER'] })).toBe(1);
    expect((await repo.findPendingCommands(runnerId)).filter((c) => c.jobId === job.id).map((c) => c.type)).toEqual(['CANCEL']);
  });

  it('skips a job row another transaction holds when asked to', async () => {
    const job = await repo.createJob({ ...base, feature: 'locks' });
    await prisma.$transaction(async (tx) => {
      await expect(bind(tx).lockById(job.id)).resolves.toEqual(expect.objectContaining({ id: job.id }));
      await expect(bind(createTestPrismaClient()).lockById(job.id, { skipLocked: true })).resolves.toBeNull();
    });
  });

  it('reads runners and loads for placement', async () => {
    const [row] = await repo.findPlacementRunners([runnerId]);
    expect(row).toEqual(expect.objectContaining({ id: runnerId, name: 'r1', bootId: 'boot-1', enabled: true, capacity: 1 }));
    await expect(repo.lockRunners([runnerId])).resolves.toEqual([runnerId]);
    const loads = await repo.findActiveLoads([runnerId]);
    expect(loads.every((l) => l.runnerId === runnerId)).toBe(true);
  });

  it('US-003 AC-30: findFlowLiveJobs returns the flow live jobs in id order and nothing else', async () => {
    const flow = (branch: string) => prisma.fleetFlow.create({ data: {
      projectId, repoId: base.repoId, entry: 'NAX', createdByType: 'USER', createdById: userId,
      branch, specSha: 'a'.repeat(40), setSha: 'a'.repeat(40),
      reviewerRole: 'reviewer', supervisorRole: 'supervisor', costCapUsd: '5',
    } });
    const target = await flow('feat/live-target');
    const otherFlow = await flow('feat/live-other');
    const job = (id: string, state: string, flowId: string) => prisma.fleetJob.create({ data: {
      id, projectId, repoId: base.repoId, ref: 'main', command: 'RUN', feature: `live-${id}`, profiles: [],
      maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600, selectorLabels: [], pinnedRunnerId: null,
      requestedById: userId, state, flowId, flowStep: 'RUN',
    } });
    await job('live-c', 'QUEUED', target.id);
    await job('live-a', 'ASSIGNED', target.id);
    await job('live-d', 'UPLOADING', target.id);
    await job('live-e', 'COMPLETED', target.id);
    await job('live-b', 'RUNNING', target.id);
    await job('live-z', 'RUNNING', otherFlow.id);
    const rows = await repo.findFlowLiveJobs(target.id);
    expect(rows.map((row) => [row.id, row.state])).toEqual([
      ['live-a', 'ASSIGNED'], ['live-b', 'RUNNING'], ['live-c', 'QUEUED'],
    ]);
  });
});

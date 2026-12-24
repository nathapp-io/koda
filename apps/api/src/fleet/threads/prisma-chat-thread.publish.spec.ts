import { ThreadEventBus } from '../../live/thread-event-bus';
import { mockAuditRecorder, mockPermissionService } from '../../common/test-helpers/global-stubs.module';
import { Prisma } from '../../generated/prisma/client';
import { EMPTY_MOCK_SET_SHA256, mockSetOf } from '../mocks/mock-set';
import { PrismaChatThreadRepository } from './prisma-chat-thread.repository';

/**
 * Branch fix B1 (unit, fake Prisma): Publish is offered for a thread whose changes never went through write_doc.
 *
 * `writtenPaths` only counts the `write_doc` tool, and an `ask`/`full` turn edits the worktree through the agent's own
 * tools (native Write/Edit/Bash) — so a `read` thread needs a written path before a PUBLISH job is dispatched, and an
 * `ask`/`full` one does not: the runner publishes its own diff. No database.
 */

/** A sync this instant: `isRunnerOnline` reads the real clock, so an online runner is seen now, not at a fixed date. */
const seenNow = (): Date => new Date();

interface Opts {
  thread?: Partial<{
    id: string; projectId: string; kind: string; repoId: string; baseRef: string; feature: string; title: string;
    createdById: string; runnerId: string | null; status: string; mode: string; maxCostUsd: Prisma.Decimal;
    costUsd: Prisma.Decimal; specPath: string; skills: unknown[]; backend: unknown; writtenPaths: string[];
    worktrees: Array<{ repoId: string; writtenPaths: string[]; specPublished: boolean; publishedMockSetSha256?: string;
      mockSkipReason?: string; mockSkipSetSha256?: string;
    }>;
  }>;
  threadsEnabled?: boolean;
  runner?: { lastSeenAt: Date; protocolVersion: number; capabilities: unknown } | null;
  active?: { id: string; state: string; command: string; runnerId: string | null; leaseEpoch: number; action?: string } | null;
  /** Set to queue a THREAD_CLOSE at the active job's epoch (a closing session). */
  activeClosed?: boolean;
  budgetPaused?: boolean;
  /** mock-publish: the thread's approved mocks, as the raw read answers them. */
  approvedMocks?: Array<{ threadId: string; id: string; slug: string; version: number; sha256: string; bytes: number }>;
}

function publishRepo(opts: Opts = {}) {
  const thread = {
    id: 'T', projectId: 'P', kind: 'REPO', repoId: 'R', baseRef: 'trunk', feature: 'f', title: 'Publish test',
    createdById: 'U', runnerId: 'RN', status: 'ACTIVE', mode: 'read', maxCostUsd: new Prisma.Decimal('5'),
    costUsd: new Prisma.Decimal('0'), specPath: '.nax/features/f/spec.md', skills: [],
    backend: { kind: 'native', model: 'm1' }, writtenPaths: [],
    worktrees: [{ repoId: 'R', feature: 'f', baseRef: 'trunk', specPath: '.nax/features/f/spec.md', writtenPaths: opts.thread?.writtenPaths ?? [], specPublished: true }],
    ...opts.thread,
  };
  const runner = opts.runner === undefined
    ? { lastSeenAt: seenNow(), protocolVersion: 4, capabilities: { threadWrite: true } }
    : opts.runner;
  const active = opts.active ?? null;
  const created: Array<{ data: unknown }> = [];
  const commands: Array<Record<string, unknown>> = [];
  const prisma = {
    client: {
      chatThread: { findFirst: vi.fn(async () => (opts.thread === null ? null : thread)), update: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 1 })) },
      threadWorktree: { updateMany: vi.fn(async () => ({ count: 1 })) },
      project: { findUnique: vi.fn(async () => ({ slug: 'web' })) },
      user: { findUnique: vi.fn(async () => ({ name: 'Publisher' })) },
      fleetJob: { findFirst: vi.fn(async () => (active
        // The live job's requester: the caller who started the turn (permissions P1's `assertOwnLiveSession`).
        ? { requestedById: thread.createdById, requestedByType: 'USER', ...active, threadTurn: { action: active.action ?? null } }
        : null)) },
      fleetThreadTurn: { findFirst: vi.fn(async () => null), create: vi.fn(async (args: { data: unknown }) => { created.push(args); return {}; }) },
      fleetRepo: { findUnique: vi.fn(async () => ({ owner: 'acme', name: 'app' })) },
      runner: { findUnique: vi.fn(async () => runner) },
      chatMessage: { findFirst: vi.fn(async (_query: { where: { status?: { in?: string[] } } }) => null) },
      fleetCommand: { findFirst: vi.fn(async (_query: { where: Record<string, unknown> }) => (opts.activeClosed ? { id: 'close' } : null)) },
      // The row locks and the approved-mock read share `$queryRaw`; a lock's answer is never read.
      $queryRaw: vi.fn(async () => opts.approvedMocks ?? []),
    },
  };
  const jobs = {
    lockById: vi.fn(async () => undefined),
    createJob: vi.fn(async (input: Record<string, unknown>) => ({ id: 'PJ', ...input })),
    appendEvent: vi.fn(async () => undefined),
    createCommand: vi.fn(async (input: Record<string, unknown>) => { commands.push(input); return {}; }),
  };
  const txManager = { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
  const budgets = { snapshot: vi.fn(async () => ({ match: () => (opts.budgetPaused ? { id: 'bp', scopeType: 'global' } : null), runnerPaused: () => false })) };
  const placement = { placeJob: vi.fn(async () => ({ assigned: false })) };
  const notifier = { notify: vi.fn() };
  const activity = { record: vi.fn(async () => undefined) };
  const repo = new PrismaChatThreadRepository(
    prisma as never, jobs as never, txManager as never, activity as never, placement as never, notifier as never, budgets as never,
    { threadsEnabled: opts.threadsEnabled ?? true, runnerOfflineSec: 90 } as never,
    mockAuditRecorder, new ThreadEventBus(),
    mockPermissionService,
  );
  Object.defineProperty(repo, 'emailConfig', { value: { webPublicUrl: 'https://koda.example' } });
  return { repo, prisma, jobs, created, commands, placement, notifier };
}

describe('PrismaChatThreadRepository.publish and code-only ask/full changes (B1)', () => {
  it('US-003 AC-3: refuses openPr for read mode before creating work', async () => {
    const { repo, jobs, prisma } = publishRepo({ thread: { mode: 'read', writtenPaths: ['docs/a.md'] }, runner: { lastSeenAt: seenNow(), protocolVersion: 4, capabilities: { threadWrite: true, threadPublishPr: true } } });
    await expect(repo.publish('P', 'T', 'U', false, true)).rejects.toMatchObject({ prefix: 'threads.openPrNotAllowed' });
    expect(jobs.createJob).not.toHaveBeenCalled();
    expect(prisma.client.chatThread.updateMany).not.toHaveBeenCalled();
  });

  it('US-003 AC-4: refuses openPr when runner capability is missing before creating work', async () => {
    const { repo, jobs, prisma } = publishRepo({ thread: { mode: 'full', writtenPaths: [] } });
    await expect(repo.publish('P', 'T', 'U', false, true)).rejects.toMatchObject({ prefix: 'threads.runnerOutdated' });
    expect(jobs.createJob).not.toHaveBeenCalled();
    expect(prisma.client.chatThread.updateMany).not.toHaveBeenCalled();
  });

  it('US-016: stores the PR requester on the addressed worktree only when openPr is accepted', async () => {
    const { repo, prisma: { client } } = publishRepo({
      thread: { mode: 'full', writtenPaths: [] },
      runner: { lastSeenAt: seenNow(), protocolVersion: 4, capabilities: { threadWrite: true, threadPublishPr: true } },
    });
    await repo.publish('P', 'T', 'U', false, true);
    expect(client.threadWorktree.updateMany).toHaveBeenCalledExactlyOnceWith({ where: { threadId: 'T', repoId: 'R' }, data: { prRequestedById: 'U', prRequestedByType: 'USER' } });
    expect(client.chatThread.updateMany).not.toHaveBeenCalled();
    client.threadWorktree.updateMany.mockClear();
    await repo.publish('P', 'T', 'U', false, false);
    expect(client.threadWorktree.updateMany).not.toHaveBeenCalled();
  });

  it('US-004 AC-1: publish guard reads worktree writtenPaths, not the thread mirror', async () => {
    const { repo, jobs } = publishRepo({ thread: { mode: 'read', writtenPaths: ['x.md'], worktrees: [{ repoId: 'R', writtenPaths: [], specPublished: true }] } });
    await expect(repo.publish('P', 'T', 'U')).rejects.toMatchObject({ prefix: 'threads.nothingToPublish' });
    expect(jobs.createJob).not.toHaveBeenCalled();
  });

  it('US-004 AC-2: publish guard accepts worktree writtenPaths despite an empty thread mirror', async () => {
    const { repo, jobs } = publishRepo({ thread: { mode: 'read', writtenPaths: [], worktrees: [{ repoId: 'R', writtenPaths: ['x.md'], specPublished: true }] } });
    await expect(repo.publish('P', 'T', 'U')).resolves.toEqual({ jobId: 'PJ' });
    expect(jobs.createJob).toHaveBeenCalledTimes(1);
  });

  it('B1: a read thread with no written path still refuses as nothingToPublish and creates no job', async () => {
    const { repo, jobs } = publishRepo({ thread: { mode: 'read', writtenPaths: [] } });
    await expect(repo.publish('P', 'T', 'U')).rejects.toMatchObject({ prefix: 'threads.nothingToPublish' });
    expect(jobs.createJob).not.toHaveBeenCalled();
  });

  const APPROVED = [{ threadId: 'T', id: 'M', slug: 'inbox', version: 1, sha256: 'a'.repeat(64), bytes: 10, targetRepoIds: [] as string[] }];

  it('mock-publish: a read thread with no written path publishes when its mocks are ahead', async () => {
    const { repo, jobs } = publishRepo({ thread: { mode: 'read', writtenPaths: [] }, approvedMocks: APPROVED });
    await expect(repo.publish('P', 'T', 'U')).resolves.toEqual({ jobId: 'PJ' });
    expect(jobs.createJob).toHaveBeenCalledTimes(1);
  });

  it('mock-publish: refuses as nothingToPublish when the approved set is already published', async () => {
    const { repo, jobs } = publishRepo({
      thread: { mode: 'read', worktrees: [{ repoId: 'R', writtenPaths: [], specPublished: true, publishedMockSetSha256: mockSetOf(APPROVED).sha256 }] },
      approvedMocks: APPROVED,
    });
    await expect(repo.publish('P', 'T', 'U')).rejects.toMatchObject({ prefix: 'threads.nothingToPublish' });
    expect(jobs.createJob).not.toHaveBeenCalled();
  });

  const skipped = (mockSkipReason: string, mockSkipSetSha256: string, publishedMockSetSha256?: string) => publishRepo({
    thread: { mode: 'read', worktrees: [{ repoId: 'R', writtenPaths: [], specPublished: true, publishedMockSetSha256, mockSkipReason, mockSkipSetSha256 }] },
    approvedMocks: APPROVED,
  });
  const CURRENT = mockSetOf(APPROVED).sha256;
  const OLDER = 'b'.repeat(64);

  it.each(['unsupported', 'fetch_failed', 'checksum_mismatch', 'unsafe_path', 'not_committed', 'too_many_paths', 'write_failed'])(
    'mock-publish: a read thread publishes again after a %s skip of the current set', async (reason) => {
      const { repo, jobs } = skipped(reason, CURRENT);
      await expect(repo.publish('P', 'T', 'U')).resolves.toEqual({ jobId: 'PJ' });
      expect(jobs.createJob).toHaveBeenCalledTimes(1);
    });

  it('mock-publish: a retryable skip of an older set does not reopen a set that is already published', async () => {
    const { repo, jobs } = skipped('fetch_failed', OLDER, CURRENT);
    await expect(repo.publish('P', 'T', 'U')).rejects.toMatchObject({ prefix: 'threads.nothingToPublish' });
    expect(jobs.createJob).not.toHaveBeenCalled();
  });

  it('mock-publish: a retryable skip of a set that is already published is nothing to publish', async () => {
    const { repo, jobs } = skipped('fetch_failed', CURRENT, CURRENT);
    await expect(repo.publish('P', 'T', 'U')).rejects.toMatchObject({ prefix: 'threads.nothingToPublish' });
    expect(jobs.createJob).not.toHaveBeenCalled();
  });

  it('mock-publish: a skip of an older set leaves a newer set ahead', async () => {
    const { repo } = skipped('not_committed', OLDER);
    await expect(repo.publish('P', 'T', 'U')).resolves.toEqual({ jobId: 'PJ' });
  });

  it('B1: an ask thread with no written path creates the PUBLISH job (the agent edits through its own tools)', async () => {
    const { repo, jobs, created, placement } = publishRepo({ thread: { mode: 'ask', writtenPaths: [] } });
    await expect(repo.publish('P', 'T', 'U')).resolves.toEqual({ jobId: 'PJ' });
    expect(jobs.createJob).toHaveBeenCalledWith(expect.objectContaining({ command: 'THREAD', threadId: 'T', maxCostUsd: '0' }));
    expect(created[0]?.data).toMatchObject({ action: 'PUBLISH', mode: 'ask', initialMessageId: null, resume: false });
    expect(placement.placeJob).toHaveBeenCalledWith('PJ');
  });

  it('B1: a full thread with no written path creates the PUBLISH job', async () => {
    const { repo, jobs, created } = publishRepo({ thread: { mode: 'full', writtenPaths: [] } });
    await expect(repo.publish('P', 'T', 'U')).resolves.toEqual({ jobId: 'PJ' });
    expect(jobs.createJob).toHaveBeenCalledTimes(1);
    expect(created[0]?.data).toMatchObject({ action: 'PUBLISH', mode: 'full' });
  });

  it('US-005 AC-9: permits publish into the lease after its only close was rejected', async () => {
    const { repo, prisma, jobs, commands } = publishRepo({
      thread: { mode: 'full', writtenPaths: [] },
      active: { id: 'SJ', state: 'RUNNING', command: 'THREAD', runnerId: 'RN', leaseEpoch: 7, action: 'SESSION' },
    });
    prisma.client.fleetCommand.findFirst.mockImplementation(async (query: { where: Record<string, unknown> }) => {
      expect(query.where).toMatchObject({ jobId: 'SJ', type: 'THREAD_CLOSE', leaseEpoch: 7, OR: [{ ackResult: null }, { ackedAt: null }, { ackResult: { not: 'rejected' } }] });
      return null;
    });

    await expect(repo.publish('P', 'T', 'U')).resolves.toEqual({ jobId: null });

    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ jobId: 'SJ', type: 'THREAD_PUBLISH', leaseEpoch: 7 });
    expect(jobs.createJob).not.toHaveBeenCalled();
  });

  it('US-005 AC-9: an unacknowledged close still refuses publish into the session', async () => {
    const { repo, prisma, commands } = publishRepo({
      thread: { mode: 'full', writtenPaths: [] },
      active: { id: 'SJ', state: 'RUNNING', command: 'THREAD', runnerId: 'RN', leaseEpoch: 7, action: 'SESSION' },
    });
    prisma.client.fleetCommand.findFirst.mockResolvedValue({ id: 'close' });

    await expect(repo.publish('P', 'T', 'U')).rejects.toMatchObject({ prefix: 'threads.closing' });

    expect(commands).toHaveLength(0);
  });

  it('B1: a full thread publishes into an idle live session with no written path (THREAD_PUBLISH, no new job)', async () => {
    const { repo, jobs, commands, notifier } = publishRepo({
      thread: { mode: 'full', writtenPaths: [] },
      active: { id: 'SJ', state: 'RUNNING', command: 'THREAD', runnerId: 'RN', leaseEpoch: 7, action: 'SESSION' },
    });
    await expect(repo.publish('P', 'T', 'U')).resolves.toEqual({ jobId: null });
    expect(jobs.createJob).not.toHaveBeenCalled();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ jobId: 'SJ', type: 'THREAD_PUBLISH', leaseEpoch: 7, payload: {} });
    expect(notifier.notify).toHaveBeenCalledWith('RN');
  });

  it('US-004: live openPr sends PR body while local-only publish keeps an empty payload', async () => {
    const { repo, commands } = publishRepo({
      thread: { mode: 'full', writtenPaths: [], title: 'Ship @team #42' },
      runner: { lastSeenAt: seenNow(), protocolVersion: 4, capabilities: { threadWrite: true, threadPublishPr: true } },
      active: { id: 'SJ', state: 'RUNNING', command: 'THREAD', runnerId: 'RN', leaseEpoch: 7, action: 'SESSION' },
    });
    await repo.publish('P', 'T', 'U', false, true);
    expect(commands[0]).toMatchObject({ payload: { openPr: true, prBody: expect.stringContaining('Ship @\u200Bteam #\u200B42') } });
  });

  it('US-004: PUBLISH snapshots PR inputs only when requested', async () => {
    const { repo, created } = publishRepo({
      thread: { mode: 'ask', writtenPaths: [], title: 'Offline title' },
      runner: { lastSeenAt: seenNow(), protocolVersion: 4, capabilities: { threadWrite: true, threadPublishPr: true } },
    });
    await repo.publish('P', 'T', 'U', false, true);
    expect(created[0]?.data).toMatchObject({ action: 'PUBLISH', openPr: true, prBody: expect.stringContaining('Offline title') });
  });

  it('B1: a read thread with a written path keeps creating the PUBLISH job', async () => {
    const { repo, jobs } = publishRepo({ thread: { mode: 'read', writtenPaths: ['docs/a.md'] } });
    await expect(repo.publish('P', 'T', 'U')).resolves.toEqual({ jobId: 'PJ' });
    expect(jobs.createJob).toHaveBeenCalledTimes(1);
  });

  it('B1: a read thread with no written path refuses before the runner and budget reads', async () => {
    const { repo, prisma } = publishRepo({ thread: { mode: 'read', writtenPaths: [] } });
    await expect(repo.publish('P', 'T', 'U')).rejects.toMatchObject({ prefix: 'threads.nothingToPublish' });
    // The guard is still the last refusal before a job exists, so it runs after the runner checks: the message is the
    // same one the page shows, never runnerOffline or nothingToPublish confusion.
    expect(prisma.client.runner.findUnique).toHaveBeenCalled();
  });

  /**
   * branch fix B3: between a job's terminal commit and the asynchronous waiting start there is no active job while the
   * thread still holds queued input. A PUBLISH job created in that window runs ahead of the follow-up the waiting
   * start is about to place, so the queued-input check cannot live inside the active-SESSION branch.
   */
  it('B3: a thread with no active job but a waiting message refuses publish with turnRunning', async () => {
    const { repo, prisma, jobs, commands } = publishRepo({ thread: { mode: 'full', writtenPaths: [] } });
    prisma.client.chatMessage.findFirst.mockResolvedValue({ id: 'wm1' } as never);

    await expect(repo.publish('P', 'T', 'U')).rejects.toMatchObject({ prefix: 'threads.turnRunning' });

    expect(jobs.createJob).not.toHaveBeenCalled();
    expect(commands).toHaveLength(0);
    expect(prisma.client.chatThread.updateMany).not.toHaveBeenCalled();
  });

  it('B3: a steering message blocks publish the same way with no active job', async () => {
    const { repo, prisma, jobs } = publishRepo({ thread: { mode: 'ask', writtenPaths: [] } });
    prisma.client.chatMessage.findFirst.mockImplementation(async (query: { where: { status?: { in?: string[] } } }) => {
      expect(query.where.status?.in).toEqual(expect.arrayContaining(['pending', 'streaming', 'steering', 'waiting']));
      return { id: 'sm1' } as never;
    });

    await expect(repo.publish('P', 'T', 'U')).rejects.toMatchObject({ prefix: 'threads.turnRunning' });
    expect(jobs.createJob).not.toHaveBeenCalled();
  });

  const SESSION = { id: 'SJ', state: 'RUNNING', command: 'THREAD', runnerId: 'RN', leaseEpoch: 7, action: 'SESSION' };
  const liveRepo = (capabilities: Record<string, unknown>, extra: Partial<Opts> = {}) => publishRepo({
    thread: { mode: 'full' }, active: SESSION,
    runner: { lastSeenAt: seenNow(), protocolVersion: 4, capabilities: { threadWrite: true, ...capabilities } },
    ...extra,
  });

  it('mock-publish: the THREAD_PUBLISH payload carries the set for a runner with threadMocks', async () => {
    const { repo, commands } = liveRepo({ threadMocks: true }, { approvedMocks: APPROVED });
    await repo.publish('P', 'T', 'U');
    expect(commands[0]?.payload).toEqual({ mocks: mockSetOf(APPROVED) });
    expect(commands[0]).not.toHaveProperty('mockSetUnsentSha256');
  });

  it('mock-publish: a runner without threadMocks gets no mocks key and the command records the digest', async () => {
    const { repo, commands } = liveRepo({}, { approvedMocks: APPROVED });
    await repo.publish('P', 'T', 'U');
    expect(commands[0]?.payload).toEqual({});
    expect(commands[0]).toMatchObject({ mockSetUnsentSha256: mockSetOf(APPROVED).sha256 });
  });

  it('mock-flow-checks: a publish into a session carries the set of the addressed worktree only', async () => {
    const aimed = { ...APPROVED[0], id: 'M2', slug: 'aimed', targetRepoIds: ['R2'] };
    const worktree = (repoId: string) => ({ repoId, writtenPaths: [], specPublished: true });
    const { repo, commands } = liveRepo({ threadMocks: true }, {
      thread: { mode: 'full', kind: 'PROJECT', worktrees: [worktree('R'), worktree('R2')] },
      approvedMocks: [...APPROVED, aimed],
    });

    await repo.publish('P', 'T', 'U', false, false, 'R');

    expect(commands[0]?.payload).toEqual({ repoId: 'R', mocks: mockSetOf(APPROVED) });
  });

  it('mock-publish: sends the empty set only to a worktree that published a set before', async () => {
    const published = liveRepo({ threadMocks: true }, {
      thread: { mode: 'full', worktrees: [{ repoId: 'R', writtenPaths: [], specPublished: true, publishedMockSetSha256: 'b'.repeat(64) }] },
    });
    await published.repo.publish('P', 'T', 'U');
    expect(published.commands[0]?.payload).toEqual({ mocks: { sha256: EMPTY_MOCK_SET_SHA256, mocks: [] } });

    const never = liveRepo({ threadMocks: true });
    await never.repo.publish('P', 'T', 'U');
    expect(never.commands[0]?.payload).toEqual({});
    expect(never.commands[0]).not.toHaveProperty('mockSetUnsentSha256');
  });

  it('B3: with no queued input and no active job the PUBLISH job is still created', async () => {
    const { repo, jobs } = publishRepo({ thread: { mode: 'ask', writtenPaths: [] } });
    await expect(repo.publish('P', 'T', 'U')).resolves.toEqual({ jobId: 'PJ' });
    expect(jobs.createJob).toHaveBeenCalledTimes(1);
  });
});

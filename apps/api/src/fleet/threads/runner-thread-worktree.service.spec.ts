import { RunnerThreadWorktreeService } from './runner-thread-worktree.service';
import type { ChatThreadKind } from '../common/thread-jobs';

/**
 * thread-grow-in-place US-009: the route's own gates, in the order the spec fixes, over collaborators that answer
 * what each case is about. The DB-backed route tests (`test/integration/fleet/thread-open-worktree.integration.spec.ts`)
 * prove the same order end to end; these cases pin the refusal values and the "writes nothing" property of each
 * refusal, without a database.
 *
 * branch fix B1: every fence, state and close gate is judged on the rows the claim transaction locked — the job row
 * first, the thread row second — so a requeue, cancel or archive that committed before the locks were taken is read
 * here. The cases below answer those gates from the locked reads, never from a read outside the transaction.
 */

const REPO = {
  id: 'R', projectId: 'P', provider: 'github' as const, owner: 'acme', name: 'app', defaultBranch: 'trunk',
  githubInstallationId: BigInt(77), host: 'https://github.com', gitlabWriteUser: null,
};
const WORKTREE = {
  id: 'w1', threadId: 'T', repoId: 'R', repo: 'acme/app', feature: 'f', baseRef: 'trunk',
  specPath: '.nax/features/f/spec.md', writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null,
  stale: false, prUrl: null, prNumber: null, prError: null, prRequestedById: null, prRequestedByType: null,
  prReviewJobId: null, prReviewError: null,
  latestSpecVersion: null, latestSpecSha256: null, latestSpecUiImpact: null, publishedSpecSha256: null,
  prState: null, removedAt: null, removedReason: null, unpublished: false, mocksAhead: false, mockSkipReason: null,
  createdAt: new Date('2026-12-01T00:00:00.000Z'), updatedAt: new Date('2026-12-01T00:00:00.000Z'),
};
const REQUEST = { leaseEpoch: 1, jobId: 'J', body: { repo: 'acme/app', feature: 'f' } };

interface Setup {
  threadsEnabled?: boolean;
  command?: string;
  threadId?: string | null;
  state?: string;
  runnerId?: string;
  leaseEpoch?: number;
  missingJob?: boolean;
  closing?: boolean;
  action?: string | null;
  gate?: { kind: ChatThreadKind; status: string } | null;
  repo?: (typeof REPO) | null;
  keys?: string[];
  worktrees?: Array<typeof WORKTREE>;
  holder?: string | null;
  /** What the deleted removed row still says about the thread's mocks. */
  removed?: { latestSpecUiImpact: string | null; publishedMockSetSha256: string | null };
}

function setup(over: Setup = {}) {
  const job = {
    id: 'J', projectId: 'P', command: over.command ?? 'THREAD', threadId: over.threadId === undefined ? 'T' : over.threadId,
    state: over.state ?? 'RUNNING', runnerId: over.runnerId ?? 'RUN', leaseEpoch: over.leaseEpoch ?? 1,
    requestedById: 'U', requestedByType: 'USER' as const,
  };
  const jobs = {
    lockById: vi.fn(async () => (over.missingJob === true ? null : job)),
    findPendingCommand: vi.fn(async () => (over.closing === true ? { id: 'c1' } : null)),
    findThreadTokenScope: vi.fn(async () => (over.action === null ? null : { threadId: 'T', kind: 'PROJECT' as const, action: over.action ?? 'SESSION' })),
    findProjectRepoByName: vi.fn(async () => (over.repo === null ? null : over.repo ?? REPO)),
  };
  const threads = {
    threadGate: vi.fn(async () => (over.gate === undefined ? { kind: 'PROJECT' as const, status: 'ACTIVE' } : over.gate)),
    listWorktrees: vi.fn(async () => over.worktrees ?? []),
    lockRepo: vi.fn(async () => undefined),
    findActiveWorktreeHolder: vi.fn(async () => over.holder ?? null),
    insertWorktree: vi.fn(async (input: { feature: string; baseRef: string; specPath: string }) => ({ ...WORKTREE, ...input })),
    deleteWorktree: vi.fn(async () => over.removed ?? null),
  };
  const fence = { holds: vi.fn((candidate: { runnerId: string; leaseEpoch: number }, runnerId: string, epoch: number) => candidate.runnerId === runnerId && candidate.leaseEpoch === epoch) };
  const permissions = { effectiveKeys: vi.fn(async () => new Set(over.keys ?? ['thread.create'])) };
  const audit = { record: vi.fn(async () => undefined) };
  const txManager = { run: vi.fn(async (fn: () => Promise<unknown>) => await fn()), isInTransaction: () => true, getClient: () => undefined };
  const service = new RunnerThreadWorktreeService(
    jobs as never, threads as never, txManager as never, fence as never, permissions as never, audit as never,
    { threadsEnabled: over.threadsEnabled ?? true } as never,
    { githubApiUrl: 'https://api.github.com', gitlabApiUrl: 'https://gitlab.com/api/v4' } as never,
  );
  return { service, jobs, threads, fence, permissions, audit, txManager };
}

const openRaw = (h: ReturnType<typeof setup>, leaseEpoch: string | undefined, body: unknown) =>
  h.service.open('RUN', 'J', leaseEpoch, body);
/** The usual call: lease epoch 1 and the AC-1 body (or `over.body`). */
const open = (h: ReturnType<typeof setup>, over: { leaseEpoch?: string; body?: unknown } = {}) =>
  openRaw(h, over.leaseEpoch === undefined ? '1' : over.leaseEpoch, over.body === undefined ? REQUEST.body : over.body);

describe('RunnerThreadWorktreeService.open (US-009)', () => {
  it('AC-1/AC-2: answers created true with the worktree assign, and records one audit entry', async () => {
    const h = setup();

    await expect(open(h)).resolves.toEqual({
      ok: true, created: true,
      worktree: {
        repoId: 'R', owner: 'acme', name: 'app', defaultBranch: 'trunk',
        cloneUrl: 'https://github.com/acme/app.git', feature: 'f', baseRef: 'trunk',
        provider: 'github', host: 'https://github.com',
      },
    });
    expect(h.threads.insertWorktree).toHaveBeenCalledWith({
      threadId: 'T', repoId: 'R', feature: 'f', baseRef: 'trunk', specPath: '.nax/features/f/spec.md',
    });
    expect(h.audit.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      key: 'thread.create', resourceType: 'thread', resourceId: 'T', projectId: 'P',
    }));
  });

  it('AC-4: answers the existing row with created false and inserts nothing', async () => {
    const h = setup({ worktrees: [WORKTREE] });

    const answer = await open(h);

    expect(answer).toMatchObject({ ok: true, created: false, worktree: { repoId: 'R', feature: 'f', baseRef: 'trunk' } });
    expect(h.threads.lockRepo).toHaveBeenCalledWith('R');
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('AC-5: a given baseRef is stored and answered as given', async () => {
    const h = setup();

    const answer = await open(h, { body: { repo: 'acme/app', feature: 'f', baseRef: 'develop' } });

    expect(answer).toMatchObject({ ok: true, created: true, worktree: { baseRef: 'develop' } });
    expect(h.threads.insertWorktree).toHaveBeenCalledWith(expect.objectContaining({ baseRef: 'develop' }));
  });

  it('AC-11: refuses feature_taken when another active thread holds the feature, and writes nothing', async () => {
    const h = setup({ holder: 'other-thread' });

    await expect(open(h)).resolves.toEqual({ ok: false, reason: 'feature_taken' });
    expect(h.threads.findActiveWorktreeHolder).toHaveBeenCalledWith('R', 'f', 'T');
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('B1: takes the job row lock, then the thread row lock, then the repository row lock, before the check it feeds', async () => {
    const h = setup();

    await open(h);

    const order = (mock: { mock: { invocationCallOrder: number[] } }): number => mock.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER;
    expect(order(h.jobs.lockById)).toBeLessThan(order(h.threads.threadGate));
    expect(h.threads.threadGate).toHaveBeenCalledWith('T', { lock: true });
    expect(order(h.threads.threadGate)).toBeLessThan(order(h.threads.lockRepo));
    expect(order(h.threads.lockRepo)).toBeLessThan(order(h.threads.listWorktrees));
    expect(order(h.threads.lockRepo)).toBeLessThan(order(h.threads.findActiveWorktreeHolder));
  });

  it('B1: every gate runs inside the claim transaction, over the rows it locked', async () => {
    const h = setup();

    await open(h);

    expect(h.txManager.run).toHaveBeenCalledTimes(1);
    const inTx = (mock: { mock: { invocationCallOrder: number[] } }): boolean =>
      (mock.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER) > (h.txManager.run.mock.invocationCallOrder[0] ?? Infinity);
    for (const read of [h.jobs.lockById, h.jobs.findPendingCommand, h.jobs.findThreadTokenScope, h.threads.threadGate, h.jobs.findProjectRepoByName]) {
      expect(inTx(read)).toBe(true);
    }
  });

  it('B1: a requeue that committed while the claim waited is refused by the locked job row (leaseEpoch moved)', async () => {
    const h = setup({ leaseEpoch: 2, state: 'QUEUED' });

    await expect(open(h)).rejects.toMatchObject({ code: 409, prefix: 'fleet.fence' });
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it.each([
    ['a cancel that ended the job', { state: 'CANCELLED' }, 'fleet.jobState'],
    ['a job that moved on to UPLOADING', { state: 'UPLOADING' }, 'fleet.jobState'],
    ['a close queued after the job was read', { closing: true }, 'threads.closing'],
    ['a requeue to another runner', { runnerId: 'OTHER' }, 'fleet.fence'],
  ])('B1: %s is read from the locked row and writes no worktree', async (_name, over: Setup, prefix: string) => {
    const h = setup(over);

    await expect(open(h)).rejects.toMatchObject({ code: 409, prefix });
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
  });

  it('B1: an archive that committed before the thread row lock was taken refuses thread_not_project and writes nothing', async () => {
    const h = setup({ gate: { kind: 'PROJECT', status: 'ARCHIVED' } });

    await expect(open(h)).resolves.toEqual({ ok: false, reason: 'thread_not_project' });
    expect(h.threads.threadGate).toHaveBeenCalledWith('T', { lock: true });
    expect(h.threads.lockRepo).not.toHaveBeenCalled();
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
  });

  it('B5: resolves the named repository directly within the project, never through the bounded listing', async () => {
    const h = setup();

    await open(h);

    expect(h.jobs.findProjectRepoByName).toHaveBeenCalledWith('P', 'acme', 'app');
    expect(h.jobs).not.toHaveProperty('findProjectRepos');
  });

  it('refuses worktree_exists when the thread already holds this repository under another feature', async () => {
    const h = setup({ worktrees: [{ ...WORKTREE, feature: 'other' }] });

    await expect(open(h)).resolves.toEqual({ ok: false, reason: 'worktree_exists' });
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
  });

  /** worktree-cleanup US-004: opening on a repository whose row was removed replaces the row in the same transaction. */
  const REMOVED = {
    ...WORKTREE, removedAt: '2026-10-17T00:00:00.000Z', removedReason: 'pr_done' as const,
  };

  it('US-004 AC-6: reopens a removed repository for another feature, deleting the removed row and inserting a fresh one', async () => {
    const h = setup({ worktrees: [REMOVED] });

    const answer = await open(h, { body: { repo: 'acme/app', feature: 'other' } });

    expect(answer).toMatchObject({ ok: true, created: true, worktree: { repoId: 'R', feature: 'other' } });
    expect(h.threads.findActiveWorktreeHolder).toHaveBeenCalledWith('R', 'other', 'T');
    expect(h.threads.deleteWorktree).toHaveBeenCalledExactlyOnceWith('w1');
    expect(h.threads.insertWorktree).toHaveBeenCalledExactlyOnceWith({
      threadId: 'T', repoId: 'R', feature: 'other', baseRef: 'trunk', specPath: '.nax/features/other/spec.md',
    });
    expect(h.threads.deleteWorktree.mock.invocationCallOrder[0])
      .toBeLessThan(h.threads.insertWorktree.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER);
    expect(h.audit.record).toHaveBeenCalledTimes(1);
  });

  it('US-004 AC-7: reopening the removed row\'s own feature also answers created true with a fresh row', async () => {
    const h = setup({ worktrees: [REMOVED] });

    const answer = await open(h);

    expect(answer).toMatchObject({ ok: true, created: true, worktree: { repoId: 'R', feature: 'f', baseRef: 'trunk' } });
    expect(h.threads.deleteWorktree).toHaveBeenCalledExactlyOnceWith('w1');
    expect(h.threads.insertWorktree).toHaveBeenCalledWith(expect.objectContaining({ feature: 'f' }));
  });

  it.each([
    ['its own feature after a merge', 'f', { prState: 'merged' }, { latestSpecUiImpact: 'changes', publishedMockSetSha256: 'abc' }],
    ['its own feature after an idle removal', 'f', { prState: 'closed', removedReason: 'idle' }, { latestSpecUiImpact: 'changes', publishedMockSetSha256: 'abc' }],
    ['its own feature after a PR closed unmerged, whose branch is gone', 'f', { prState: 'closed' }, { latestSpecUiImpact: 'changes' }],
    ['another feature', 'other', { prState: 'merged' }, { latestSpecUiImpact: 'changes' }],
  ])('mock-publish: what a reopen keeps for %s', async (_name, feature, over, kept) => {
    const h = setup({ worktrees: [{ ...REMOVED, ...over } as unknown as typeof WORKTREE], removed: { latestSpecUiImpact: 'changes', publishedMockSetSha256: 'abc' } });

    await open(h, { body: { repo: 'acme/app', feature } });

    expect(h.threads.insertWorktree).toHaveBeenCalledExactlyOnceWith({
      threadId: 'T', repoId: 'R', feature, baseRef: 'trunk', specPath: `.nax/features/${feature}/spec.md`, ...kept,
    });
  });

  it('US-004: a feature_taken refusal while reopening deletes nothing', async () => {
    const h = setup({ worktrees: [REMOVED], holder: 'other-thread' });

    await expect(open(h, { body: { repo: 'acme/app', feature: 'other' } })).resolves.toEqual({ ok: false, reason: 'feature_taken' });
    expect(h.threads.deleteWorktree).not.toHaveBeenCalled();
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
  });

  it('US-004: a live row on the repository is still idempotent and deletes nothing', async () => {
    const h = setup({ worktrees: [WORKTREE] });

    await expect(open(h)).resolves.toMatchObject({ ok: true, created: false });
    expect(h.threads.deleteWorktree).not.toHaveBeenCalled();
  });

  it.each([
    ['a REPO thread', { gate: { kind: 'REPO' as ChatThreadKind, status: 'ACTIVE' } }],
    ['a WORKSPACE thread', { gate: { kind: 'WORKSPACE' as ChatThreadKind, status: 'ACTIVE' } }],
    ['an archived PROJECT thread', { gate: { kind: 'PROJECT' as ChatThreadKind, status: 'ARCHIVED' } }],
    ['a thread row that is gone', { gate: null }],
  ])('refuses thread_not_project for %s', async (_name, over) => {
    const h = setup(over);

    await expect(open(h)).resolves.toEqual({ ok: false, reason: 'thread_not_project' });
    expect(h.threads.lockRepo).not.toHaveBeenCalled();
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
  });

  it.each<[string, { repo?: string; feature?: string; baseRef?: string }, string]>([
    ['a repository the project does not have', { repo: 'acme/other' }, 'repo_unknown'],
    ['a repository name that is not owner/name', { repo: 'acme' }, 'repo_unknown'],
    ['a feature outside the dispatch pattern', { feature: 'no spaces' }, 'feature_invalid'],
    ['a feature that climbs out of its directory', { feature: '..' }, 'feature_invalid'],
    ['a baseRef with an unserialisable ref name', { baseRef: 'feat/x..y' }, 'baseRef_invalid'],
  ])('refuses %s with its reason, and writes nothing', async (_name, body, reason) => {
    const h = setup({ repo: body.repo === 'acme/other' ? null : REPO });

    await expect(open(h, { body: { repo: 'acme/app', feature: 'f', ...body } })).resolves.toEqual({ ok: false, reason });
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
  });

  it('refuses repo_unknown when the name is not two segments without asking the repository read', async () => {
    const h = setup();

    await expect(open(h, { body: { repo: 'acme', feature: 'f' } })).resolves.toEqual({ ok: false, reason: 'repo_unknown' });
    expect(h.jobs.findProjectRepoByName).not.toHaveBeenCalled();
  });

  it('refuses repo_not_fetchable for a repository the session cannot clone', async () => {
    const h = setup({ repo: { ...REPO, githubInstallationId: null } });

    await expect(open(h)).resolves.toEqual({ ok: false, reason: 'repo_not_fetchable' });
    expect(h.threads.lockRepo).not.toHaveBeenCalled();
  });

  it('refuses forbidden when the job requester no longer holds thread.create in the project', async () => {
    const h = setup({ keys: ['project.read'] });

    await expect(open(h)).resolves.toEqual({ ok: false, reason: 'forbidden' });
    expect(h.permissions.effectiveKeys).toHaveBeenCalledWith({ type: 'USER', id: 'U' }, { projectId: 'P' });
    expect(h.threads.lockRepo).not.toHaveBeenCalled();
  });

  it.each([
    ['AC-12: threads disabled', { threadsEnabled: false }, {}, 'threads.disabled'],
    ['AC-6: a stale lease', {}, { leaseEpoch: '2' }, 'fleet.fence'],
    ['AC-9: a job that is not a THREAD job', { command: 'PLAN' }, {}, 'fleet.notThreadJob'],
    ['a THREAD job with no thread', { threadId: null }, {}, 'fleet.notThreadJob'],
    ['AC-7: a job that is not RUNNING', { state: 'ASSIGNED' }, {}, 'fleet.jobState'],
    ['AC-10: a pending THREAD_CLOSE', { closing: true }, {}, 'threads.closing'],
    ['AC-8: a turn that is not SESSION', { action: 'PUBLISH' }, {}, 'threads.sessionTurn'],
    ['a THREAD job with no turn row', { action: null }, {}, 'threads.sessionTurn'],
  ])('answers %s as 409 %s and writes no worktree', async (_name, over: Setup, openOver, prefix: string) => {
    const h = setup(over);

    await expect(open(h, openOver)).rejects.toMatchObject({ code: 409, prefix });
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
  });

  it('answers an unknown job as 404 fleet.jobs', async () => {
    const h = setup({ missingJob: true });

    await expect(open(h)).rejects.toMatchObject({ code: 404, prefix: 'fleet.jobs' });
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing leaseEpoch', undefined, REQUEST.body, 'leaseEpoch'],
    ['a non-numeric leaseEpoch', 'abc', REQUEST.body, 'leaseEpoch'],
    ['a body that is not an object', '1', 'acme/app', 'body'],
    ['a missing repo', '1', { feature: 'f' }, 'repo'],
    ['a missing feature', '1', { repo: 'acme/app' }, 'feature'],
    ['a baseRef that is not a string', '1', { repo: 'acme/app', feature: 'f', baseRef: [] }, 'baseRef'],
  ])('answers %s as 400 threads.input', async (_name, leaseEpoch: string | undefined, body: unknown, reason: string) => {
    const h = setup();

    await expect(openRaw(h, leaseEpoch, body)).rejects.toMatchObject({ prefix: 'threads.input', args: { reason } });
    expect(h.txManager.run).not.toHaveBeenCalled();
  });
});

describe('RunnerThreadWorktreeService.open at the 100 live worktree cap (review-deferred-lows US-005)', () => {
  const REMOVED_AT = '2026-10-17T00:00:00.000Z';
  const one = (index: number, over: Partial<typeof WORKTREE> = {}) => ({
    ...WORKTREE, id: `w-${index}`, repoId: `repo-${index}`, feature: `feature-${index}`, ...over,
  });
  const liveRows = (count: number) => Array.from({ length: count }, (_, index) => one(index));
  const removedRows = (count: number, start = 0) => Array.from({ length: count }, (_, index) =>
    one(start + index, { repoId: `gone-${start + index}`, feature: `gone-${start + index}`, removedAt: REMOVED_AT, removedReason: 'idle' as const }));

  it('AC-10: refuses worktree_limit for a repository with no row when the thread already holds 100 live worktrees', async () => {
    const h = setup({ worktrees: liveRows(100) });

    await expect(open(h)).resolves.toEqual({ ok: false, reason: 'worktree_limit' });
  });

  it('AC-11: that refused open never inserts a worktree', async () => {
    const h = setup({ worktrees: liveRows(100) });

    await open(h);

    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('AC-12: refuses worktree_limit for a repository whose only row is removed when the thread holds 100 other live rows', async () => {
    const removed = { ...WORKTREE, id: 'w-removed', repoId: 'R', feature: 'f', removedAt: REMOVED_AT, removedReason: 'pr_done' as const };
    const h = setup({ worktrees: [...liveRows(100), removed] });

    await expect(open(h)).resolves.toEqual({ ok: false, reason: 'worktree_limit' });
    expect(h.threads.deleteWorktree).not.toHaveBeenCalled();
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
  });

  it('AC-13: the idempotent reopen of a live worktree of the repository and feature stays ok at 100 live worktrees', async () => {
    const existing = { ...WORKTREE, id: 'w-live', repoId: 'R', feature: 'f' };
    const h = setup({ worktrees: [...liveRows(99), existing] });

    const answer = await open(h);

    expect(answer).toMatchObject({ ok: true, created: false, worktree: { repoId: 'R', feature: 'f' } });
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
  });

  it('AC-14: a thread with 99 live rows and 5 removed rows still opens a repository with no row', async () => {
    const h = setup({ worktrees: [...liveRows(99), ...removedRows(5, 100)] });

    const answer = await open(h);

    expect(answer).toMatchObject({ ok: true, created: true, worktree: { repoId: 'R', feature: 'f' } });
    expect(h.threads.insertWorktree).toHaveBeenCalledTimes(1);
  });
});

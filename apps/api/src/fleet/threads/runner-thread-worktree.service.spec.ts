import { RunnerThreadWorktreeService } from './runner-thread-worktree.service';
import type { ChatThreadKind } from '../common/thread-jobs';

/**
 * thread-grow-in-place US-009: the route's own gates, in the order the spec fixes, over collaborators that answer
 * what each case is about. The DB-backed route tests (`test/integration/fleet/thread-open-worktree.integration.spec.ts`)
 * prove the same order end to end; these cases pin the refusal values and the "writes nothing" property of each
 * refusal, without a database.
 */

const REPO = {
  id: 'R', projectId: 'P', provider: 'github' as const, owner: 'acme', name: 'app', defaultBranch: 'trunk',
  githubInstallationId: BigInt(77), gitlabWriteUser: null,
};
const WORKTREE = {
  id: 'w1', threadId: 'T', repoId: 'R', repo: 'acme/app', feature: 'f', baseRef: 'trunk',
  specPath: '.nax/features/f/spec.md', writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null,
  stale: false, prUrl: null, prNumber: null, prError: null, prRequestedById: null, prRequestedByType: null,
  prReviewJobId: null, prReviewError: null, createdAt: new Date('2026-12-01T00:00:00.000Z'), updatedAt: new Date('2026-12-01T00:00:00.000Z'),
};
const REQUEST = { leaseEpoch: 1, jobId: 'J', body: { repo: 'acme/app', feature: 'f' } };

interface Setup {
  threadsEnabled?: boolean;
  command?: string;
  threadId?: string | null;
  state?: string;
  closing?: boolean;
  action?: string | null;
  gate?: { kind: ChatThreadKind; status: string } | null;
  repos?: Array<typeof REPO>;
  keys?: string[];
  worktrees?: Array<typeof WORKTREE>;
  holder?: string | null;
  repo?: string | null;
}

function setup(over: Setup = {}) {
  const job = {
    id: 'J', projectId: 'P', command: over.command ?? 'THREAD', threadId: over.threadId === undefined ? 'T' : over.threadId,
    state: over.state ?? 'RUNNING', runnerId: 'RUN', leaseEpoch: 1, requestedById: 'U', requestedByType: 'USER' as const,
  };
  const jobs = {
    findById: vi.fn(async () => job),
    findPendingCommand: vi.fn(async () => (over.closing === true ? { id: 'c1' } : null)),
    findThreadTokenScope: vi.fn(async () => (over.action === null ? null : { threadId: 'T', kind: 'PROJECT' as const, action: over.action ?? 'SESSION' })),
    findProjectRepos: vi.fn(async () => (over.repo === null ? [] : over.repos ?? [REPO])),
  };
  const threads = {
    threadGate: vi.fn(async () => (over.gate === undefined ? { kind: 'PROJECT' as const, status: 'ACTIVE' } : over.gate)),
    listWorktrees: vi.fn(async () => over.worktrees ?? []),
    lockRepo: vi.fn(async () => undefined),
    findActiveWorktreeHolder: vi.fn(async () => over.holder ?? null),
    insertWorktree: vi.fn(async (input: { feature: string; baseRef: string; specPath: string }) => ({ ...WORKTREE, ...input })),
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
/** The usual call: lease epoch 1 (or `over.leaseEpoch`) and the AC-1 body (or `over.body`). */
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

  it('takes the repository row lock before it looks for the existing row or a holder', async () => {
    const h = setup();

    await open(h);

    expect(h.threads.lockRepo.mock.invocationCallOrder[0])
      .toBeLessThan(h.threads.listWorktrees.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER);
    expect(h.threads.lockRepo.mock.invocationCallOrder[0])
      .toBeLessThan(h.threads.findActiveWorktreeHolder.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER);
  });

  it('refuses worktree_exists when the thread already holds this repository under another feature', async () => {
    const h = setup({ worktrees: [{ ...WORKTREE, feature: 'other' }] });

    await expect(open(h)).resolves.toEqual({ ok: false, reason: 'worktree_exists' });
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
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

  it.each([
    ['a repository the project does not have', { repo: 'acme/other' }, 'repo_unknown'],
    ['a repository name that is not owner/name', { repo: 'acme' }, 'repo_unknown'],
    ['a feature outside the dispatch pattern', { feature: 'no spaces' }, 'feature_invalid'],
    ['a feature that climbs out of its directory', { feature: '..' }, 'feature_invalid'],
    ['a baseRef with an unserialisable ref name', { baseRef: 'feat/x..y' }, 'baseRef_invalid'],
  ])('refuses %s with its reason, and writes nothing', async (_name, body, reason) => {
    const h = setup();

    await expect(open(h, { body: { repo: 'acme/app', feature: 'f', ...body } })).resolves.toEqual({ ok: false, reason });
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
  });

  it('refuses repo_not_fetchable for a repository the session cannot clone', async () => {
    const h = setup({ repos: [{ ...REPO, githubInstallationId: null }] });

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
  ])('answers %s as 409 %s and never opens the claim transaction', async (_name, over: Setup, openOver, prefix: string) => {
    const h = setup(over);

    await expect(open(h, openOver)).rejects.toMatchObject({ code: 409, prefix });
    expect(h.txManager.run).not.toHaveBeenCalled();
    expect(h.threads.insertWorktree).not.toHaveBeenCalled();
  });

  it('answers an unknown job as 404 fleet.jobs', async () => {
    const h = setup();
    h.jobs.findById.mockResolvedValue(null);

    await expect(open(h)).rejects.toMatchObject({ code: 404, prefix: 'fleet.jobs' });
    expect(h.txManager.run).not.toHaveBeenCalled();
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

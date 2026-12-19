import { PrismaFleetJobRepository } from './prisma-fleet-job.repository';
import { DELIVERY_HEADER, deliveryText, MAX_DELIVERED_NOTES } from '../assistant/actions/outcome-delivery';
import { requestOutcomeNote } from '../assistant/requests/request-outcome-note';
import { THREAD_LIMITS } from '../common/thread-jobs';
import type { ApprovalRequestStatus } from '../../../approvals/domain/approval.domain';

/**
 * US-001 AC-13: findThreadAssign returns the thread's title on the ASSIGN's thread block.
 * A Prisma-shaped stub stands in for the database; the select on ChatThread must ask for title.
 */
describe('PrismaFleetJobRepository.findThreadAssign title (US-001 AC-13)', () => {
  it('returns title "Add auth" from ChatThread.title', async () => {
    const fleetThreadTurn = {
      findUnique: vi.fn(async () => ({
        jobId: 'j1', threadId: 't1', action: 'SESSION', initialMessageId: null, instructions: 'go',
        backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
      })),
    };
    const chatThread = {
      findUnique: vi.fn(async (args: { select: Record<string, boolean> }) => {
        const row = { id: 't1', feature: 'auth', title: 'Add auth' };
        return Object.fromEntries(Object.keys(args.select).map((k) => [k, row[k as keyof typeof row]]));
      }),
    };
    const prisma = { client: { fleetThreadTurn, chatThread } };
    const repo = new PrismaFleetJobRepository(prisma as never);

    const assign = await repo.findThreadAssign('j1');

    expect(chatThread.findUnique).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ title: true }) }));
    expect(assign).toEqual(expect.objectContaining({ threadId: 't1', feature: 'auth', title: 'Add auth' }));
  });
});

/**
 * US-005 AC-13: findThreadAssign normalizes the thread's kind for the ASSIGN's `kind` (1a-R1): the row's PROJECT
 * kind wins, anything else (absent, unknown) is REPO. A PROJECT row has no feature, so the job's own
 * `thread-<threadId>` name is sent instead.
 */
describe('PrismaFleetJobRepository.findThreadAssign kind (US-005 AC-13)', () => {
  const stub = (row: { kind?: string; feature?: string | null }) => {
    const fleetThreadTurn = {
      findUnique: vi.fn(async () => ({
        jobId: 'j1', threadId: 't1', action: 'SESSION', initialMessageId: null, instructions: 'go',
        backend: { kind: 'native' }, skills: [], resume: false,
      })),
    };
    const chatThread = {
      findUnique: vi.fn(async (args: { select: Record<string, boolean> }) =>
        Object.fromEntries(Object.keys(args.select).map((k) => [k, (row as Record<string, unknown>)[k]]))),
    };
    const repo = new PrismaFleetJobRepository({ client: { fleetThreadTurn, chatThread } } as never);
    return { repo, chatThread };
  };

  it('AC-13: a row with no kind returns kind REPO and the row feature', async () => {
    const { repo, chatThread } = stub({ kind: undefined, feature: 'auth' });
    expect(await repo.findThreadAssign('j1')).toMatchObject({ kind: 'REPO', feature: 'auth' });
    expect(chatThread.findUnique).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ kind: true }) }));
  });

  it('returns kind PROJECT and the job feature for a PROJECT row with no feature of its own', async () => {
    const { repo } = stub({ kind: 'PROJECT', feature: null });
    expect(await repo.findThreadAssign('j1')).toMatchObject({ kind: 'PROJECT', feature: 'thread-t1' });
  });

  it('workspace AC-1 preserves WORKSPACE and fallback feature', async () => {
    const { repo } = stub({ kind: 'WORKSPACE', feature: null });
    expect(await repo.findThreadAssign('j1')).toMatchObject({ kind: 'WORKSPACE', feature: 'thread-t1' });
  });

  it('treats an unknown kind as REPO', async () => {
    const { repo } = stub({ kind: 'FUTURE', feature: 'auth' });
    expect(await repo.findThreadAssign('j1')).toMatchObject({ kind: 'REPO' });
  });
});

/**
 * 2aw US-001 AC-7..AC-10, AC-12 at the unit level: the initial message's text is rebuilt from the actions
 * `sendMessage` delivered on it, in `createdAt` then `id` order, and nothing is read when the turn has no initial
 * message. The PG round-trip lives in test/integration/fleet/assistant-action-delivery.integration.spec.ts.
 */
describe('PrismaFleetJobRepository.findThreadAssign delivery text (2aw US-001)', () => {
  const noteRow = (over: Partial<{ requestId: string; tool: string; status: ApprovalRequestStatus; result: unknown }> = {}) => ({
    requestId: over.requestId ?? 'a1',
    tool: over.tool ?? 'koda_add_comment',
    request: { status: over.status ?? 'rejected', result: over.result ?? null },
  });

  const stub = (opts: {
    initialMessageId: string | null;
    delivered?: ReturnType<typeof noteRow>[];
    content?: string;
    /** thread-pipeline-awareness US-005: the ledger rows this delivery message carried, oldest first. */
    outcomes?: Array<{ id: string; content: string }>;
    /** thread-steer US-004: the messages joined into the lead's turn, already in `seq` order. */
    joined?: Array<{ id: string; content: string; images?: unknown[] }>;
  }) => {
    const fleetThreadTurn = {
      findUnique: vi.fn(async () => ({
        jobId: 'j1', threadId: 't1', action: 'SESSION', initialMessageId: opts.initialMessageId, instructions: 'go',
        backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
      })),
    };
    const chatThread = {
      findUnique: vi.fn(async (args: { select: Record<string, boolean> }) => {
        const row: Record<string, unknown> = { id: 't1', feature: 'auth', title: 'Add auth', kind: 'REPO' };
        return Object.fromEntries(Object.keys(args.select).map((k) => [k, row[k]]));
      }),
    };
    // thread-steer US-004: the turn's lead and the messages joined into it are one read, in `seq` order.
    const chatMessage = {
      findMany: vi.fn(async (args: { select: Record<string, boolean> }) =>
        [{ id: opts.initialMessageId, content: opts.content ?? 'go', images: [] }, ...(opts.joined ?? [])]
          .map((row) => Object.fromEntries(Object.keys(args.select).map((k) => [k, (row as Record<string, unknown>)[k] ?? []])))),
    };
    const assistantActionRequest = { findMany: vi.fn(async () => opts.delivered ?? []) };
    // thread-pipeline-awareness US-005: the ledger rows delivered on the same message, read after the action links.
    const threadOutcome = { findMany: vi.fn(async () => opts.outcomes ?? []) };
    const repo = new PrismaFleetJobRepository({ client: { fleetThreadTurn, chatThread, chatMessage, assistantActionRequest, threadOutcome } } as never);
    return { repo, assistantActionRequest, chatMessage, threadOutcome };
  };

  it('delivers the notes of the actions delivered on the initial message, in order, above the content', async () => {
    const first = noteRow({ requestId: 'a1', status: 'executed', result: { text: 'did it' } });
    const second = noteRow({ requestId: 'a2', status: 'rejected' });
    const { repo } = stub({ initialMessageId: 'm1', delivered: [first, second] });

    const assign = await repo.findThreadAssign('j1');

    expect(assign?.initialMessage).toEqual({
      messageId: 'm1',
      text: `${DELIVERY_HEADER}\n${requestOutcomeNote({ requestId: first.requestId, tool: first.tool, status: first.request.status, result: first.request.result })}\n${requestOutcomeNote({ requestId: second.requestId, tool: second.tool, status: second.request.status, result: second.request.result })}\n\ngo`,
    });
  });

  it('reads the actions delivered on that message, oldest first, and only the deliverable statuses', async () => {
    const { repo, assistantActionRequest } = stub({ initialMessageId: 'm1', delivered: [] });

    await repo.findThreadAssign('j1');

    expect(assistantActionRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { deliveredMessageId: 'm1', request: { status: { in: ['executed', 'failed', 'rejected', 'expired', 'cancelled'] } } },
      orderBy: [{ createdAt: 'asc' }, { requestId: 'asc' }],
    }));
  });

  it('answers the message content unchanged when no action was delivered on it', async () => {
    const { repo } = stub({ initialMessageId: 'm1', delivered: [], content: 'do the thing' });

    expect((await repo.findThreadAssign('j1'))?.initialMessage).toEqual({ messageId: 'm1', text: 'do the thing' });
  });

  it('AC-12: answers the same text on every assign, writing nothing', async () => {
    const { repo, assistantActionRequest } = stub({ initialMessageId: 'm1', delivered: [noteRow()] });

    const first = await repo.findThreadAssign('j1');
    const second = await repo.findThreadAssign('j1');

    expect(second?.initialMessage).toEqual(first?.initialMessage);
    expect(assistantActionRequest.findMany).toHaveBeenCalledTimes(2);
    expect(assistantActionRequest).not.toHaveProperty('update');
  });

  it('US-004: joins the messages the batch added to the lead with a blank line, in seq order', async () => {
    const { repo } = stub({ initialMessageId: 'm1', content: 'alpha', joined: [{ id: 'm2', content: 'beta', images: [] }] });

    expect((await repo.findThreadAssign('j1'))?.initialMessage).toEqual({ messageId: 'm1', text: 'alpha\n\nbeta' });
  });

  /**
   * thread-pipeline-awareness US-005 AC-8 (the preservation half): with no ledger rows delivered on the message, the
   * rebuilt text is exactly US-001's — `deliveryText` of the action notes and the content. The ledger is still read:
   * that read is what makes the outcome table part of the same reconstruction.
   */
  it('US-005 AC-8: rebuilds deliveryText of the action notes alone when no ledger row names the message', async () => {
    const action = noteRow({ requestId: 'a1', status: 'executed', result: { text: 'did it' } });
    const { repo, threadOutcome } = stub({ initialMessageId: 'm1', delivered: [action], outcomes: [], content: 'go' });

    const assign = await repo.findThreadAssign('j1');

    const note = requestOutcomeNote({ requestId: action.requestId, tool: action.tool, status: action.request.status, result: action.request.result });
    expect(assign?.initialMessage?.text).toBe(deliveryText([note], 'go', THREAD_LIMITS.messageMaxBytes).text);
    expect(threadOutcome.findMany).toHaveBeenCalledWith({
      where: { deliveredMessageId: 'm1' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: MAX_DELIVERED_NOTES - 1, select: { id: true, content: true },
    });
  });

  it('US-005: rebuilds the ledger notes delivered on that message after the action notes', async () => {
    const action = noteRow({ requestId: 'a1', status: 'executed', result: { text: 'did it' } });
    const { repo } = stub({
      initialMessageId: 'm1', delivered: [action], content: 'go',
      outcomes: [{ id: 'o1', content: 'Job j1 (RUN f in acme/app) ended FAILED, reason "boom". Cost $0.' }],
    });

    const assign = await repo.findThreadAssign('j1');

    const note = requestOutcomeNote({ requestId: action.requestId, tool: action.tool, status: action.request.status, result: action.request.result });
    expect(assign?.initialMessage?.text).toBe(`${DELIVERY_HEADER}\n${note}\nJob j1 (RUN f in acme/app) ended FAILED, reason "boom". Cost $0.\n\ngo`);
  });

  it('US-004: reads the batch by the lead and the messages whose batchLeadId is it, ordered by seq', async () => {
    const { repo, chatMessage } = stub({ initialMessageId: 'm1', joined: [] });

    await repo.findThreadAssign('j1');

    expect(chatMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { OR: [{ id: 'm1' }, { batchLeadId: 'm1' }] },
      orderBy: { seq: 'asc' },
    }));
  });

  it('AC-10: reads no actions and answers initialMessage null when the turn has no initial message', async () => {
    // The client stub has no `pendingAction` delegate at all: any read would throw.
    const fleetThreadTurn = {
      findUnique: vi.fn(async () => ({
        jobId: 'j1', threadId: 't1', action: 'SESSION', initialMessageId: null, instructions: 'go',
        backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
      })),
    };
    const chatThread = {
      findUnique: vi.fn(async (args: { select: Record<string, boolean> }) => {
        const row: Record<string, unknown> = { feature: 'auth', title: 'Add auth', kind: 'REPO' };
        return Object.fromEntries(Object.keys(args.select).map((k) => [k, row[k]]));
      }),
    };
    const repo = new PrismaFleetJobRepository({ client: { fleetThreadTurn, chatThread } } as never);

    await expect(repo.findThreadAssign('j1')).resolves.toMatchObject({ initialMessage: null });
  });
});

/**
 * thread-grow-in-place US-013 (F1): a PROJECT PUBLISH or DISCARD addresses one worktree, and the ASSIGN carries that
 * row — its feature is the branch the runner publishes on (and the doc path it may commit) and the tip a discard
 * re-detaches to. A REPO thread's action keeps its single `threads/<id>/wt` layout and reads no worktree row at all.
 */
describe('PrismaFleetJobRepository.findThreadAssign worktree of a PROJECT action (US-013 F1)', () => {
  const worktreeRow = {
    repoId: 'r2', feature: 'f2', baseRef: 'trunk',
    repo: { owner: 'acme', name: 'lib', defaultBranch: 'trunk', provider: 'github', host: null },
  };

  const stub = (opts: {
    action: 'SESSION' | 'PUBLISH' | 'DISCARD';
    kind?: string;
    repoId?: string | null;
    worktree?: unknown;
    sessionWorktrees?: unknown[];
  }) => {
    const fleetThreadTurn = {
      findUnique: vi.fn(async () => ({
        jobId: 'j1', threadId: 't1', action: opts.action, repoId: opts.repoId ?? null, initialMessageId: null,
        instructions: 'go', backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
      })),
    };
    const chatThread = {
      findUnique: vi.fn(async (args: { select: Record<string, boolean> }) => {
        const row: Record<string, unknown> = {
          feature: null, title: 'Worktrees', kind: opts.kind ?? 'PROJECT', worktrees: opts.sessionWorktrees ?? [],
        };
        return Object.fromEntries(Object.keys(args.select).map((k) => [k, row[k]]));
      }),
    };
    const threadWorktree = { findUnique: vi.fn(async () => opts.worktree ?? null) };
    const repo = new PrismaFleetJobRepository({ client: { fleetThreadTurn, chatThread, threadWorktree } } as never);
    return { repo, threadWorktree, chatThread };
  };

  it.each(['PUBLISH', 'DISCARD'] as const)('attaches the addressed worktree row, with its own feature, for a PROJECT %s', async (action) => {
    const { repo, threadWorktree } = stub({ action, repoId: 'r2', worktree: worktreeRow });

    const assign = await repo.findThreadAssign('j1');

    expect(threadWorktree.findUnique).toHaveBeenCalledWith({
      // worktree-cleanup US-004: a removed row is left out of the assignment.
      where: { threadId_repoId: { threadId: 't1', repoId: 'r2' }, removedAt: null },
      select: expect.objectContaining({ repoId: true, feature: true, baseRef: true }),
    });
    expect(assign?.targetRepoId).toBe('r2');
    expect(assign?.worktrees).toEqual([{
      repoId: 'r2', feature: 'f2', baseRef: 'trunk', owner: 'acme', name: 'lib', defaultBranch: 'trunk', provider: 'github',
    }]);
  });

  it('US-004: a PROJECT SESSION assign reads only the thread\'s live worktrees', async () => {
    const { repo, chatThread } = stub({ action: 'SESSION', sessionWorktrees: [worktreeRow] });

    await repo.findThreadAssign('j1');

    expect(chatThread.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({
        worktrees: expect.objectContaining({ where: { removedAt: null } }),
      }),
    }));
  });

  it('US-004: omits worktrees when the addressed row is removed', async () => {
    const { repo } = stub({ action: 'DISCARD', repoId: 'r2', worktree: null });

    expect(await repo.findThreadAssign('j1')).not.toHaveProperty('worktrees');
  });

  it('attaches no worktrees key for a REPO thread\'s action and reads no worktree row', async () => {
    const { repo, threadWorktree } = stub({ action: 'PUBLISH', kind: 'REPO', repoId: 'r2', worktree: worktreeRow });

    const assign = await repo.findThreadAssign('j1');

    expect(threadWorktree.findUnique).not.toHaveBeenCalled();
    expect(assign?.targetRepoId).toBe('r2');
    expect(assign).not.toHaveProperty('worktrees');
  });

  it('omits worktrees when the addressed worktree row is gone', async () => {
    const { repo } = stub({ action: 'DISCARD', repoId: 'r-elsewhere', worktree: null });

    expect(await repo.findThreadAssign('j1')).not.toHaveProperty('worktrees');
  });

  it('still attaches every worktree of a PROJECT SESSION and reads no single target row', async () => {
    const sessionRow = [worktreeRow, { ...worktreeRow, repoId: 'r1', feature: 'f1', repo: { ...worktreeRow.repo, name: 'app' } }];
    const { repo, threadWorktree } = stub({ action: 'SESSION', sessionWorktrees: sessionRow });

    const assign = await repo.findThreadAssign('j1');

    expect(threadWorktree.findUnique).not.toHaveBeenCalled();
    expect(assign?.worktrees?.map((w) => w.repoId)).toEqual(['r2', 'r1']);
  });
});

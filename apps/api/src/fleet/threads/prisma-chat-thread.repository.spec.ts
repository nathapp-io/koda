import { mockSetOf } from '../mocks/mock-set';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { ThreadEventBus } from '../../live/thread-event-bus';
import { mockAuditRecorder, mockPermissionService } from '../../common/test-helpers/global-stubs.module';
import { Prisma } from '../../generated/prisma/client';
import { MAX_PENDING_ACTIONS } from '../assistant/requests/assistant-action-request.domain';
import { DELIVERABLE_STATUSES, DELIVERY_HEADER, deliveryText, MAX_DELIVERED_NOTES } from '../assistant/actions/outcome-delivery';
import { requestOutcomeNote } from '../assistant/requests/request-outcome-note';
import type { ApprovalRequestStatus } from '../../approvals/domain/approval.domain';
import { THREAD_LIMITS } from '../common/thread-jobs';
import { PrismaChatThreadRepository } from './prisma-chat-thread.repository';

/** ticket-spec-step US-001: the ticket select every read that reaches `mapThread` merges into its include. */
const ticketInclude = { ticket: { select: {
  id: true, number: true, title: true, status: true, deletedAt: true, project: { select: { key: true } },
} } };

/** thread-grow-in-place US-002: the worktrees every read that reaches `mapThread` also loads, in the same query. */
const worktreesInclude = {
  worktrees: { include: { repo: { select: { owner: true, name: true } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
};

/** The include a read or write reaching `mapThread` passes: the thread's ticket and its worktrees together. */
const threadInclude = { ...worktreesInclude, ...ticketInclude };

/** A ChatMessage row as Prisma returns it, including the fold-internal round columns. */
const row = {
  id: 'm2', threadId: 'T', seq: 2, jobId: 'J', turnId: 't1', role: 'assistant', authorUserId: null,
  clientMessageId: null, content: 'Hello', toolSummary: null, status: 'streaming', errorReason: null,
  usage: null, costUsd: null, costSource: null, streamRound: 1, streamRoundStart: 0,
  createdAt: new Date('2026-10-14T00:00:00.000Z'),
};

/**
 * A `command` fake: the thread row, the current THREAD job (state RUNNING, action `action`), and no close command.
 * `txManager.run` calls through; `createCommand` records what it queues. `requester` is the job's requester, which
 * permissions P1 US-002 compares against the caller before it steers a live session.
 */
function commandRepo(opts: { action: 'SESSION' | 'PUBLISH' | 'DISCARD'; pendingQuestion?: unknown; pendingApprovals?: unknown; requester?: { id: string; type: string } }) {
  const threadRow = {
    id: 'T', projectId: 'P', createdById: 'U', pendingQuestion: opts.pendingQuestion ?? null,
    pendingApprovals: opts.pendingApprovals ?? null, status: 'ACTIVE',
  };
  const requester = opts.requester ?? { id: 'U', type: 'USER' };
  const job = { id: 'J', state: 'RUNNING', runnerId: 'R', leaseEpoch: 4, command: 'THREAD', requestedById: requester.id, requestedByType: requester.type };
  const prisma = {
    client: {
      chatThread: { findFirst: vi.fn(async () => threadRow) },
      fleetJob: { findFirst: vi.fn(async () => ({ ...job, threadTurn: { action: opts.action } })) },
      fleetThreadTurn: { findUnique: vi.fn(async () => ({ action: opts.action })) },
      fleetCommand: { findFirst: vi.fn(async () => null) },
      $queryRaw: vi.fn(async () => []),
    },
  };
  const jobs = { lockById: vi.fn(async () => undefined), createCommand: vi.fn(async () => ({})) };
  const txManager = { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
  const notifier = { notify: vi.fn() };
  const repo = new PrismaChatThreadRepository(
    prisma as never, jobs as never, txManager as never, {} as never, {} as never, notifier as never, {} as never,
    { threadsEnabled: true } as never,
    mockAuditRecorder, new ThreadEventBus(),
    mockPermissionService,
  );
  return { repo, jobs, notifier };
}

/**
 * thread-steer US-002: `sendRefusalFor`'s `countQueued` option. Only the default (sends) is exercised over PG by
 * `thread-steer-send.integration.spec.ts`; the counting mode is what US-005's mode change and publish consume, so its
 * seam is pinned here until they pass it.
 */
describe('mapMessage turn timing fields (US-001)', () => {
  const repository = new PrismaChatThreadRepository(
    { client: {} } as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    { threadsEnabled: true } as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService,
  );
  const mapMessage = (message: object) => (repository as unknown as { mapMessage: (value: object) => unknown }).mapMessage(message);

  it('AC-8: preserves populated and null timing dates on mapped messages', () => {
    const firstTextAt = new Date('2026-12-17T10:00:03.200Z');
    const turnEndedAt = new Date('2026-12-17T10:00:41.000Z');
    expect(mapMessage({ ...row, firstTextAt, turnEndedAt })).toMatchObject({ firstTextAt, turnEndedAt });
    expect(mapMessage({ ...row, firstTextAt: null, turnEndedAt: null })).toMatchObject({ firstTextAt: null, turnEndedAt: null });
  });
});

describe('PrismaChatThreadRepository send refusal and queued input (thread-steer US-002)', () => {
  /** A repository whose Prisma fake answers `sendRefusalFor` alone: which status lists hold a message, and the job. */
  function refusalRepo(opts: { open?: boolean; queued?: boolean; job?: { id: string; state: string; leaseEpoch: number } | null } = {}) {
    const messageFindFirst = vi.fn(async (args: { where: { status: { in: string[] } } }) => {
      const counts = args.where.status.in.includes('steering');
      return (counts ? opts.queued : opts.open) ? { id: 'M' } : null;
    });
    const prisma = { client: {
      chatMessage: { findFirst: messageFindFirst, count: vi.fn(async () => 0) },
      fleetJob: { findFirst: vi.fn(async () => opts.job ?? null) },
      fleetRepo: { findFirst: vi.fn(async () => null) },
      runner: { findUnique: vi.fn(async () => null) },
      fleetCommand: { findFirst: vi.fn(async () => null) },
    } };
    const repo = new PrismaChatThreadRepository(
      prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      { snapshot: vi.fn(async () => ({ match: () => null })) } as never,
      { threadsEnabled: true, runnerOfflineSec: 120 } as never, mockAuditRecorder, new ThreadEventBus(),
 mockPermissionService,
    );
    const sendRefusalFor = (repo as unknown as {
      sendRefusalFor: (
        thread: object, job: object | null, options?: { countQueued?: boolean },
      ) => Promise<{ refusal: string | null; openTurn: boolean; closeRequested: boolean }>;
    }).sendRefusalFor.bind(repo);
    const thread = {
      id: 'T', kind: 'REPO', status: 'ACTIVE', runnerId: null, repoId: null, projectId: 'P',
      costUsd: new Prisma.Decimal(0), maxCostUsd: new Prisma.Decimal(5),
    };
    return { call: (job: object | null, options?: { countQueued?: boolean }) => sendRefusalFor(thread, job, options), messageFindFirst };
  }

  const runningJob = { id: 'J', state: 'RUNNING', leaseEpoch: 1 };

  it('answers turnRunning for a queued message only when countQueued is set', async () => {
    const { call } = refusalRepo({ queued: true, job: runningJob });

    await expect(call(runningJob)).resolves.toMatchObject({ refusal: null, openTurn: false });
    await expect(call(runningJob, { countQueued: true })).resolves.toMatchObject({ refusal: 'turnRunning' });
  });

  it('answers turnRunning for an open message with or without countQueued', async () => {
    const { call } = refusalRepo({ open: true, job: runningJob });

    await expect(call(runningJob)).resolves.toMatchObject({ refusal: 'turnRunning', openTurn: true });
    await expect(call(runningJob, { countQueued: true })).resolves.toMatchObject({ refusal: 'turnRunning' });
  });

  it('reports the steer facts it read: no open turn and no close on a plain running job', async () => {
    const { call } = refusalRepo({ job: runningJob });

    await expect(call(runningJob)).resolves.toMatchObject({ refusal: null, openTurn: false, closeRequested: false });
  });
});

describe('PrismaChatThreadRepository rejected close retries (US-005)', () => {
  it.each([{ close: null, refusal: null }, { close: { id: 'effective' }, refusal: 'closing' as const }])(
    'AC-6: send uses the current lease effective-close query (effective=$refusal)', async ({ close, refusal }) => {
      const fleetCommandFindFirst = vi.fn(async () => close);
      const prisma = { client: {
        fleetJob: { findFirst: vi.fn(async () => ({ id: 'J', state: 'RUNNING', leaseEpoch: 4 })) },
        fleetRepo: { findFirst: vi.fn(async () => null) },
        runner: { findUnique: vi.fn(async () => ({ lastSeenAt: new Date(), protocolVersion: 4 })) },
        fleetCommand: { findFirst: fleetCommandFindFirst },
        chatMessage: { findFirst: vi.fn(async () => null), count: vi.fn(async () => 0) },
      } };
      const budgets = { snapshot: vi.fn(async () => ({ match: () => null })) };
      const repo = new PrismaChatThreadRepository(
        prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, budgets as never,
        { threadsEnabled: true, runnerOfflineSec: 120 } as never, mockAuditRecorder, new ThreadEventBus(),
 mockPermissionService,
      );

      await expect(repo.sendRefusalOf('P', {
        id: 'T', kind: 'REPO', status: 'ACTIVE', runnerId: 'R', repoId: 'repo',
        costUsd: '0', maxCostUsd: '5',
      } as never)).resolves.toBe(refusal);
      expect(fleetCommandFindFirst).toHaveBeenCalledWith({ where: expect.objectContaining({
        jobId: 'J', type: 'THREAD_CLOSE', leaseEpoch: 4,
        OR: [{ ackResult: null }, { ackedAt: null }, { ackResult: { not: 'rejected' } }],
      }), select: { id: true } });
    },
  );

  it('refuses session control when an effective close is still pending', async () => {
    const { repo, jobs } = commandRepo({ action: 'SESSION', pendingQuestion: { requestId: 'q1' } });
    const prisma = (repo as unknown as { prisma: { client: { fleetCommand: { findFirst: ReturnType<typeof vi.fn> } } } }).prisma;
    prisma.client.fleetCommand.findFirst.mockResolvedValue({ id: 'pending-close' });

    await expect(repo.command({ kind: 'project', projectId: 'P' }, 'T', 'U', 'THREAD_ANSWER', { requestId: 'q1', text: 'answer' }))
      .rejects.toMatchObject({ prefix: 'threads.noSession', httpStatus: 409 });
    expect(jobs.createCommand).not.toHaveBeenCalled();
  });

  it('rejects an approved stop when the confirmed session has been replaced', async () => {
    const { repo, jobs } = commandRepo({ action: 'SESSION', pendingQuestion: null });
    await expect(repo.command({ kind: 'project', projectId: 'P' }, 'T', 'U', 'THREAD_STOP_TURN', {}, true, 'old'))
      .rejects.toThrow(ConflictAppException);
    expect(jobs.createCommand).not.toHaveBeenCalled();
  });

  it('queues session control after an acknowledged rejected close, scoped to the current lease', async () => {
    const { repo, jobs } = commandRepo({ action: 'SESSION', pendingQuestion: { requestId: 'q1' } });
    const prisma = (repo as unknown as { prisma: { client: { fleetCommand: { findFirst: ReturnType<typeof vi.fn> } } } }).prisma;
    prisma.client.fleetCommand.findFirst.mockImplementation(async (query: { where: Record<string, unknown> }) => {
      expect(query.where).toMatchObject({ jobId: 'J', type: 'THREAD_CLOSE', leaseEpoch: 4 });
      expect(query.where).toHaveProperty('OR');
      return null;
    });

    await repo.command({ kind: 'project', projectId: 'P' }, 'T', 'U', 'THREAD_ANSWER', { requestId: 'q1', text: 'ready' });

    expect(jobs.createCommand).toHaveBeenCalledWith(expect.objectContaining({ type: 'THREAD_ANSWER', leaseEpoch: 4 }));
  });
});

describe('PrismaChatThreadRepository.command while a PUBLISH or DISCARD job is active (US-004)', () => {
  it('AC-14: answers threads.noSession for an end-session on a live PUBLISH job', async () => {
    const { repo, jobs } = commandRepo({ action: 'PUBLISH' });
    await expect(repo.command({ kind: 'project', projectId: 'P' }, 'T', 'U', 'THREAD_CLOSE', {})).rejects.toMatchObject({ prefix: 'threads.noSession' });
    expect(jobs.createCommand).not.toHaveBeenCalled();
  });

  it('AC-14: answers threads.noSession for a stop on a live DISCARD job', async () => {
    const { repo, jobs } = commandRepo({ action: 'DISCARD' });
    await expect(repo.command({ kind: 'project', projectId: 'P' }, 'T', 'U', 'THREAD_STOP_TURN', {})).rejects.toMatchObject({ prefix: 'threads.noSession' });
    expect(jobs.createCommand).not.toHaveBeenCalled();
  });

  it('AC-15: an answer on a live PUBLISH job with no pending question answers threads.noQuestion first', async () => {
    const { repo, jobs } = commandRepo({ action: 'PUBLISH' });
    await expect(repo.command({ kind: 'project', projectId: 'P' }, 'T', 'U', 'THREAD_ANSWER', { requestId: 'q1', text: 'yes' })).rejects.toMatchObject({ prefix: 'threads.noQuestion' });
    expect(jobs.createCommand).not.toHaveBeenCalled();
  });

  it('AC-15: C2-D7 covers only stop and end-session, so an answer with a matching question still reaches the job', async () => {
    const { repo, jobs } = commandRepo({ action: 'PUBLISH', pendingQuestion: { requestId: 'q1' } });
    await repo.command({ kind: 'project', projectId: 'P' }, 'T', 'U', 'THREAD_ANSWER', { requestId: 'q1', text: 'yes' });
    expect(jobs.createCommand).toHaveBeenCalledWith(expect.objectContaining({ type: 'THREAD_ANSWER', jobId: 'J' }));
  });

  it('a stop on a live SESSION job still queues the command', async () => {
    const { repo, jobs, notifier } = commandRepo({ action: 'SESSION' });
    await repo.command({ kind: 'project', projectId: 'P' }, 'T', 'U', 'THREAD_STOP_TURN', {});
    expect(jobs.createCommand).toHaveBeenCalledWith(expect.objectContaining({ type: 'THREAD_STOP_TURN', jobId: 'J', leaseEpoch: 4 }));
    expect(notifier.notify).toHaveBeenCalledWith('R');
  });
});

/**
 * Permissions P1 US-002: input that steers a live turn belongs to the turn's requester. An answer into
 * someone else's RUNNING SESSION job is refused with 409 `threads.sessionOtherPrincipal` and writes
 * nothing; a stop or end-session carries no input and is not affected.
 */
describe('PrismaChatThreadRepository.command session ownership (US-002)', () => {
  it('AC-13: refuses an answer into another principal\'s live SESSION job without queuing a command', async () => {
    const { repo, jobs, notifier } = commandRepo({ action: 'SESSION', pendingQuestion: { requestId: 'q1' }, requester: { id: 'U', type: 'USER' } });

    // The any-row `thread.answer` holder (canOperate) passes the creator compare, so the session rule decides.
    await expect(repo.command({ kind: 'project', projectId: 'P' }, 'T', 'other-admin', 'THREAD_ANSWER', { requestId: 'q1', text: 'yes' }, true))
      .rejects.toMatchObject({ prefix: 'threads.sessionOtherPrincipal', httpStatus: 409 });

    expect(jobs.createCommand).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('AC-13: answers the requester\'s own live session with the answer command', async () => {
    const { repo, jobs } = commandRepo({ action: 'SESSION', pendingQuestion: { requestId: 'q1' }, requester: { id: 'U', type: 'USER' } });

    await repo.command({ kind: 'project', projectId: 'P' }, 'T', 'U', 'THREAD_ANSWER', { requestId: 'q1', text: 'yes' });

    expect(jobs.createCommand).toHaveBeenCalledWith(expect.objectContaining({ type: 'THREAD_ANSWER', payload: { requestId: 'q1', text: 'yes' } }));
  });

  it('compares the requester\'s type too, so an agent id equal to a user id is a different principal', async () => {
    const { repo, jobs } = commandRepo({ action: 'SESSION', pendingQuestion: { requestId: 'q1' }, requester: { id: 'U', type: 'AGENT' } });

    await expect(repo.command({ kind: 'project', projectId: 'P' }, 'T', 'U', 'THREAD_ANSWER', { requestId: 'q1', text: 'yes' }))
      .rejects.toMatchObject({ prefix: 'threads.sessionOtherPrincipal' });

    expect(jobs.createCommand).not.toHaveBeenCalled();
  });

  it('leaves stop and end-session alone on another principal\'s live SESSION job', async () => {
    for (const type of ['THREAD_STOP_TURN', 'THREAD_CLOSE']) {
      const { repo, jobs } = commandRepo({ action: 'SESSION', requester: { id: 'someone-else', type: 'USER' } });
      await repo.command({ kind: 'project', projectId: 'P' }, 'T', 'U', type, {}, true);
      expect(jobs.createCommand).toHaveBeenCalledWith(expect.objectContaining({ type }));
    }
  });
});

/**
 * thread-agents-modes US-008: a decision payload is checked against `pendingApprovals` and a text payload against
 * `pendingQuestion`, so neither form can answer the other's request. Both keep every other check of the command.
 */
describe('PrismaChatThreadRepository.command approval decisions (US-008)', () => {
  const pendingApproval = { requestId: 'r1', tool: 'bash', summary: 'Run the test suite', expiresAt: '2026-11-24T01:00:00.000Z' };
  const command = (repo: PrismaChatThreadRepository, payload: object, canOperate = false) =>
    repo.command({ kind: 'project', projectId: 'P' }, 'T', 'U', 'THREAD_ANSWER', payload, canOperate);

  it('AC-1: queues the decision command for a pending request', async () => {
    const { repo, jobs } = commandRepo({ action: 'SESSION', pendingApprovals: [pendingApproval] });

    await command(repo, { requestId: 'r1', decision: 'allow' });

    expect(jobs.createCommand).toHaveBeenCalledWith(expect.objectContaining({
      type: 'THREAD_ANSWER', payload: { requestId: 'r1', decision: 'allow' },
    }));
  });

  it('AC-4: answers threads.noApproval for a request that is not pending and queues nothing', async () => {
    const { repo, jobs } = commandRepo({ action: 'SESSION', pendingApprovals: [pendingApproval] });

    await expect(command(repo, { requestId: 'r2', decision: 'allow' }))
      .rejects.toMatchObject({ prefix: 'threads.noApproval', httpStatus: 409 });
    expect(jobs.createCommand).not.toHaveBeenCalled();
  });

  it('AC-3: a decision needs no pending question and leaves one pending', async () => {
    const { repo, jobs } = commandRepo({ action: 'SESSION', pendingQuestion: { requestId: 'q1' }, pendingApprovals: [pendingApproval] });

    await command(repo, { requestId: 'r1', decision: 'deny' });

    expect(jobs.createCommand).toHaveBeenCalledWith(expect.objectContaining({ payload: { requestId: 'r1', decision: 'deny' } }));
  });

  it('AC-8: a text answer for a request that is only pending approval answers threads.noQuestion', async () => {
    const { repo, jobs } = commandRepo({ action: 'SESSION', pendingApprovals: [pendingApproval] });

    await expect(command(repo, { requestId: 'r1', text: 'yes' }))
      .rejects.toMatchObject({ prefix: 'threads.noQuestion', httpStatus: 409 });
    expect(jobs.createCommand).not.toHaveBeenCalled();
  });

  it('AC-9: records the decision as an approve audit entry naming the decision', async () => {
    const { repo } = commandRepo({ action: 'SESSION', pendingApprovals: [pendingApproval] });
    const record = vi.mocked(mockAuditRecorder.record);
    record.mockClear();

    await command(repo, { requestId: 'r1', decision: 'deny' });

    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'thread.answer', resourceType: 'thread', resourceId: 'T', summary: expect.stringContaining('deny'),
    }));
  });

  it('a text answer still records the plain answer summary', async () => {
    const { repo } = commandRepo({ action: 'SESSION', pendingQuestion: { requestId: 'q1' } });
    const record = vi.mocked(mockAuditRecorder.record);
    record.mockClear();

    await command(repo, { requestId: 'q1', text: 'yes' });

    expect(record).toHaveBeenCalledWith(expect.objectContaining({ key: 'thread.answer', summary: 'answered' }));
  });

  it('a decision into another principal\'s live session is refused like a text answer', async () => {
    const { repo, jobs } = commandRepo({
      action: 'SESSION', pendingApprovals: [pendingApproval], requester: { id: 'other', type: 'USER' },
    });

    await expect(command(repo, { requestId: 'r1', decision: 'allow' }, true))
      .rejects.toMatchObject({ prefix: 'threads.sessionOtherPrincipal', httpStatus: 409 });
    expect(jobs.createCommand).not.toHaveBeenCalled();
  });
});

describe('PrismaChatThreadRepository listing filters and creator names (US-001)', () => {
  it('AC-5: lists three creators with one user lookup and names missing creators null', async () => {
    const rows = ['u1', 'a1', 'gone'].map((createdById, index) => ({
      id: `t${index + 1}`, kind: 'REPO', projectId: 'P', repoId: 'R', baseRef: 'main', feature: null,
      title: `Thread ${index}`, createdById, runnerId: null, backend: { kind: 'native' }, status: 'ACTIVE',
      archivedAt: null, skills: [], maxCostUsd: { toString: () => '5' }, costUsd: { toString: () => '0' },
      tokens: null, specPath: null, pendingQuestion: null, session: null, lastActivityAt: new Date(0), createdAt: new Date(0),
      writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null, prUrl: null, prNumber: null,
      prError: null, prReviewJobId: null, prReviewError: null,
    }));
    const threadFindMany = vi.fn(async () => rows);
    const userFindMany = vi.fn(async () => [{ id: 'u1', name: ' Ada ', email: 'ada@example.test' }]);
    const agentFindMany = vi.fn(async () => [{ id: 'a1', name: 'Builder' }]);
    const fleetFindMany = vi.fn(async () => []);
    const prisma = { client: {
      chatThread: { findMany: threadFindMany }, fleetJob: { findMany: fleetFindMany },
      user: { findMany: userFindMany }, agent: { findMany: agentFindMany },
    } } as never;
    const repo = new PrismaChatThreadRepository(prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService);

    const listed = await repo.list({ kind: 'project', projectId: 'P' }, undefined, 0, 20);

    expect(userFindMany).toHaveBeenCalledTimes(1);
    expect(listed.map(thread => thread.createdByName)).toEqual(['Ada', 'Builder', null]);
  });

  it('restricts slot holders to the current project or the viewer’s private threads', async () => {
    const findMany = vi.fn(async () => []);
    const prisma = { client: { fleetThreadTurn: { findMany } } } as never;
    const repo = new PrismaChatThreadRepository(prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService);
    await repo.slotHolders({ kind: 'project', projectId: 'P' }, ['r1']);
    await repo.slotHolders({ kind: 'workspace', userId: 'u1' }, ['r1']);
    const filter = { action: 'SESSION', job: { state: 'RUNNING', runnerId: { in: ['r1'] } } };
    expect(findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({ where: {
      ...filter, thread: { projectId: 'P', kind: { not: 'WORKSPACE' } },
    } }));
    expect(findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({ where: {
      ...filter, thread: { createdById: 'u1', kind: 'WORKSPACE' },
    } }));
  });

  it("AC-1: maps a slot holder's thread creator", async () => {
    const findMany = vi.fn(async () => [{
      jobId: 'j1', job: { runnerId: 'r1' },
      thread: { id: 't1', title: 'Visible', createdById: 'u2', messages: [] },
    }]);
    const prisma = { client: { fleetThreadTurn: { findMany } } } as never;
    const repo = new PrismaChatThreadRepository(prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService);

    await expect(repo.slotHolders({ kind: 'project', projectId: 'P' }, ['r1'])).resolves.toEqual([
      { id: 't1', title: 'Visible', createdById: 'u2', jobId: 'j1', runnerId: 'r1', turnId: undefined },
    ]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ thread: { select: expect.objectContaining({ createdById: true }) } }) }));
  });

  it('AC-2/3: counts running SESSION jobs by runner without filtering thread scope', async () => {
    const groupBy = vi.fn(async (_query: { where: Record<string, unknown> }) => [{ runnerId: 'r1', _count: { _all: 2 } }, { runnerId: 'r2', _count: { _all: 4 } }]);
    const prisma = { client: { fleetJob: { groupBy } } } as never;
    const repo = new PrismaChatThreadRepository(prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService);

    await expect(repo.slotSessionCounts(['r1', 'r2'])).resolves.toEqual(new Map([['r1', 2], ['r2', 4]]));
    const [query] = groupBy.mock.calls[0];
    expect(query).toMatchObject({ by: ['runnerId'], where: { state: 'RUNNING', runnerId: { in: ['r1', 'r2'] }, threadTurn: { is: { action: 'SESSION' } } } });
    expect(query.where.thread).toBeUndefined();
  });

  it('filters by title/feature literally and creator while preserving scope and status', async () => {
    const findMany = vi.fn(async () => []);
    const prisma = { client: { chatThread: { findMany }, fleetJob: { findMany: vi.fn(async () => []) }, user: { findMany: vi.fn(async () => []) }, agent: { findMany: vi.fn(async () => []) } } } as never;
    const repo = new PrismaChatThreadRepository(prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService);
    await repo.list({ kind: 'project', projectId: 'P' }, 'ARCHIVED', 0, 20, { q: '100%', createdBy: { id: 'u1', type: 'USER' } });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      projectId: 'P', status: 'ARCHIVED', createdById: 'u1', createdByType: 'USER',
      AND: [{ OR: [{ title: { contains: '100\\%', mode: 'insensitive' } }, { feature: { contains: '100\\%', mode: 'insensitive' } }] }],
    }) }));
  });
});

describe('PrismaChatThreadRepository message mapping (US-003)', () => {
  function repoWith(findMany: (args: unknown) => Promise<unknown[]>): PrismaChatThreadRepository {
    const prisma = { client: { chatMessage: { findMany: vi.fn(findMany) } } } as never;
    return new PrismaChatThreadRepository(
      prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      mockAuditRecorder, new ThreadEventBus(),
      mockPermissionService,
    );
  }

  /** The repository's thread mapping, driven through get() with a stub Prisma row. */
  function repoOfThreadRow(threadRow: Record<string, unknown>, job: Record<string, unknown> | null = null): PrismaChatThreadRepository {
    const prisma = {
      client: {
        chatThread: { findFirst: vi.fn(async () => threadRow) },
        fleetJob: { findFirst: vi.fn(async () => job) },
        // mock-publish: the thread's approved mocks, read once for its live worktrees.
        $queryRaw: vi.fn(async () => []),
      },
    } as never;
    return new PrismaChatThreadRepository(prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService);
  }

  const threadRow = (over: Record<string, unknown> = {}) => ({
    id: 'T', projectId: 'P', kind: 'REPO', repoId: 'R', baseRef: 'trunk', feature: 'f', title: 'x', createdById: 'U', runnerId: null,
    backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: { toString: () => '5' },
    costUsd: { toString: () => '0' }, tokens: null, specPath: 's', pendingQuestion: null, session: null,
    lastActivityAt: new Date(0), createdAt: new Date(0), ...over,
  });

  /**
   * thread-grow-in-place US-002: a `create()` double — the row the nested create answers, the repository lock query
   * and the active-holder lookup. A `holder` makes that lookup answer a thread id, so a refused create is observable
   * without a database.
   */
  function createRepo(create: ReturnType<typeof vi.fn>, holder: string | null = null) {
    const queryRaw = vi.fn(async () => []);
    const holderFindFirst = vi.fn(async () => (holder === null ? null : { threadId: holder }));
    const prisma = { client: {
      chatThread: { create }, threadWorktree: { findFirst: holderFindFirst }, $queryRaw: queryRaw,
    } } as never;
    const repo = new PrismaChatThreadRepository(prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService);
    return { repo, queryRaw, holderFindFirst };
  }

  it('US-003 AC13: messages() returns rows without threadId, streamRound or streamRoundStart', async () => {
    const repo = repoWith(async () => [row]);
    const [message] = await repo.messages('T', 0, 100);
    expect(message).toMatchObject({ id: 'm2', seq: 2, content: 'Hello', status: 'streaming', turnId: 't1' });
    expect(Object.hasOwn(message as object, 'threadId')).toBe(false);
    expect(Object.hasOwn(message as object, 'streamRound')).toBe(false);
    expect(Object.hasOwn(message as object, 'streamRoundStart')).toBe(false);
  });

  it('US-003 AC13: messages() keeps costUsd as a string and null when unpriced', async () => {
    const repo = repoWith(async () => [{ ...row, costUsd: { toString: () => '0.0123' } }, row]);
    const [priced, unpriced] = await repo.messages('T', 0, 100);
    expect(priced?.costUsd).toBe('0.0123');
    expect(unpriced?.costUsd).toBeNull();
  });

  it.each([['USER', 'U2'], ['AGENT', null]])('identifies the human requester on a %s job', async (type, expected) => {
    const repo = repoOfThreadRow(threadRow(), { id: 'J', state: 'RUNNING', requestedByType: type, requestedById: 'U2' });
    const thread = await repo.get({ kind: 'project', projectId: 'P' }, 'T');
    expect(thread?.activeJob).toEqual({ id: 'J', state: 'RUNNING', requesterUserId: expected });
  });

  it('US-004 AC15: get() maps the stored session JSON onto the thread record', async () => {
    const session = { jobId: 'J', state: 'closed', resumed: false, contextReset: false, reason: 'idle', at: 'A' };
    const threadRow = {
      id: 'T', projectId: 'P', repoId: 'R', baseRef: 'trunk', feature: 'f', title: 'x', createdById: 'U', runnerId: null,
      backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: { toString: () => '5' },
      costUsd: { toString: () => '0' }, tokens: null, specPath: 's', pendingQuestion: null, session,
      lastActivityAt: new Date(0), createdAt: new Date(0),
    };
    const prisma = {
      client: {
        chatThread: { findFirst: vi.fn(async () => threadRow) },
        fleetJob: { findFirst: vi.fn(async () => null) },
      },
    } as never;
    const repo = new PrismaChatThreadRepository(prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService);
    const thread = await repo.get({ kind: 'project', projectId: 'P' }, 'T');
    expect(thread?.session).toEqual(session);
  });

  it('US-003 AC-12: get() passes a session with projectCodeUnavailableOn through unchanged', async () => {
    const session = {
      jobId: 'J', state: 'live', resumed: false, contextReset: false, reason: null, at: 'A', projectCodeUnavailableOn: 'wk-mac',
    };
    const repo = repoOfThreadRow(threadRow({ kind: 'PROJECT', session }));

    const thread = await repo.get({ kind: 'project', projectId: 'P' }, 'T');

    expect(thread?.session).toEqual(session);
    expect(thread?.session?.projectCodeUnavailableOn).toBe('wk-mac');
  });

  it('US-004 AC12: get() maps a thread with no session to a null session', async () => {
    const repo = repoOfThreadRow(threadRow({ session: null }));

    expect((await repo.get({ kind: 'project', projectId: 'P' }, 'T'))?.session).toBeNull();
  });

  it('US-016: get() carries write-path state on the worktree only, never on the thread record', async () => {
    const lastWrite = { kind: 'published', jobId: 'j1', at: '2026-10-15T00:00:00.000Z', sha: 'a'.repeat(40), paths: ['docs/a.md'], ignored: [] };
    const worktreeRow = {
      id: 'W', threadId: 'T', repoId: 'R', feature: 'f', baseRef: 'trunk', specPath: 's',
      writtenPaths: ['docs/a.md'], publishedSha: 'a'.repeat(40), specPublished: true, lastWrite, stale: false,
      prUrl: null, prNumber: null, prError: null, prRequestedById: null, prRequestedByType: null,
      prReviewJobId: null, prReviewError: null, publishedMockSetSha256: null, mockSkipReason: null, mockSkipSetSha256: null,
      createdAt: new Date(0), updatedAt: new Date(0), repo: { owner: 'acme', name: 'app' },
    };
    const repo = repoOfThreadRow(threadRow({ worktrees: [worktreeRow] }));

    const thread = await repo.get({ kind: 'project', projectId: 'P' }, 'T');

    expect(thread?.worktrees).toEqual([expect.objectContaining({
      repo: 'acme/app', writtenPaths: ['docs/a.md'], publishedSha: 'a'.repeat(40), specPublished: true, lastWrite,
    })]);
    for (const field of ['writtenPaths', 'publishedSha', 'specPublished', 'lastWrite', 'prUrl', 'prNumber', 'prError', 'prReviewJobId', 'prReviewError']) {
      expect(Object.hasOwn(thread as object, field)).toBe(false);
    }
  });

  it('US-016: create() maps the thread record without any per-worktree field', async () => {
    const createdRow = {
      id: 'T', projectId: 'P', repoId: 'R', baseRef: 'trunk', feature: 'f', title: 'x', createdById: 'U', runnerId: null,
      backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: { toString: () => '5' },
      costUsd: { toString: () => '0' }, tokens: null, specPath: 's', pendingQuestion: null, session: null,
      worktrees: [],
      lastActivityAt: new Date(0), createdAt: new Date(0),
    };
    const { repo } = createRepo(vi.fn(async () => createdRow));
    const thread = await repo.create({ kind: 'REPO', projectId: 'P', repoId: 'R', baseRef: 'trunk', feature: 'f', title: 'x', createdById: 'U', backend: { kind: 'native' }, skills: [], maxCostUsd: '5', ticketId: null });
    expect(thread).toMatchObject({ id: 'T', worktrees: [] });
    for (const field of ['writtenPaths', 'publishedSha', 'specPublished', 'lastWrite', 'prUrl', 'prNumber', 'prError', 'prReviewJobId', 'prReviewError']) {
      expect(Object.hasOwn(thread as object, field)).toBe(false);
    }
  });

  it('US-003: create() writes specPath from the feature for a REPO thread and null for a PROJECT thread', async () => {
    const createdRow = {
      id: 'T', projectId: 'P', repoId: null, baseRef: null, feature: null, title: 'x', createdById: 'U', runnerId: null,
      backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: { toString: () => '5' },
      costUsd: { toString: () => '0' }, tokens: null, specPath: null, pendingQuestion: null, session: null,
      writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null,
      lastActivityAt: new Date(0), createdAt: new Date(0),
    };
    const create = vi.fn(async () => createdRow);
    const { repo } = createRepo(create);

    await repo.create({ kind: 'PROJECT', projectId: 'P', repoId: null, baseRef: null, feature: null, title: 'x', createdById: 'U', backend: { kind: 'native' }, skills: [], maxCostUsd: '5', ticketId: null });
    expect(create).toHaveBeenLastCalledWith({ data: expect.objectContaining({ kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null }), include: threadInclude });
    // thread-grow-in-place US-002: a PROJECT thread starts with no worktree, so the create nests none.
    expect(create).toHaveBeenLastCalledWith({ data: expect.not.objectContaining({ worktrees: expect.anything() }), include: threadInclude });

    await repo.create({ kind: 'REPO', projectId: 'P', repoId: 'R', baseRef: 'trunk', feature: 'add-auth', title: 'x', createdById: 'U', backend: { kind: 'native' }, skills: [], maxCostUsd: '5', ticketId: 'tk' });
    expect(create).toHaveBeenLastCalledWith({ data: expect.objectContaining({ kind: 'REPO', repoId: 'R', feature: 'add-auth', specPath: '.nax/features/add-auth/spec.md', ticketId: 'tk' }), include: threadInclude });
    // …and a REPO thread's create nests its one worktree, so the create response already carries it.
    expect(create).toHaveBeenLastCalledWith({ data: expect.objectContaining({ worktrees: { create: {
      repoId: 'R', feature: 'add-auth', baseRef: 'trunk', specPath: '.nax/features/add-auth/spec.md',
    } } }), include: threadInclude });
  });

  it('US-002: get() maps a PROJECT row to kind PROJECT with null repo fields', async () => {
    const repo = repoOfThreadRow(threadRow({ kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null }));
    expect(await repo.get({ kind: 'project', projectId: 'P' }, 'T')).toMatchObject({
      kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null,
    });
  });

  it('US-002: get() maps a row with no kind (written before the column) to kind REPO', async () => {
    const withoutKind = threadRow();
    delete withoutKind.kind;
    const repo = repoOfThreadRow(withoutKind);
    expect(await repo.get({ kind: 'project', projectId: 'P' }, 'T')).toMatchObject({ kind: 'REPO', repoId: 'R', feature: 'f' });
  });

  it('US-002: get() maps an unknown stored kind to kind REPO', async () => {
    const repo = repoOfThreadRow(threadRow({ kind: 'FUTURE' }));
    expect((await repo.get({ kind: 'project', projectId: 'P' }, 'T'))?.kind).toBe('REPO');
  });

  it('US-001 AC-8: get() maps a stored WORKSPACE kind to kind WORKSPACE', async () => {
    const repo = repoOfThreadRow(threadRow({ kind: 'WORKSPACE', repoId: null, baseRef: null, feature: null, specPath: null }));
    expect((await repo.get({ kind: 'workspace', userId: 'U' }, 'T'))?.kind).toBe('WORKSPACE');
  });

  it('US-001 AC-9: get() maps the stored projectId onto the record', async () => {
    const repo = repoOfThreadRow(threadRow({ kind: 'WORKSPACE', repoId: null, baseRef: null, feature: null, specPath: null }));
    expect((await repo.get({ kind: 'workspace', userId: 'U' }, 'T'))?.projectId).toBe('P');
  });

  it('US-003 AC13: messages() passes the after-seq filter and limit to the query', async () => {
    const findMany = vi.fn(async () => []);
    const prisma = { client: { chatMessage: { findMany } } } as never;
    const repo = new PrismaChatThreadRepository(prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService);
    await repo.messages('T', 4, 25);
    // thread-images US-005: every message read carries its images, in position order.
    expect(findMany).toHaveBeenCalledWith({
      where: { threadId: 'T', seq: { gt: 4 } }, orderBy: { seq: 'asc' }, take: 25,
      include: { images: { orderBy: { position: 'asc' }, select: { id: true, mime: true, width: true, height: true, expiredAt: true } } },
    });
  });
});

/**
 * S5b US-004 — the thread detail's pending actions (2a-D12): the read is a unit test with a fake Prisma client,
 * because the entry shape and the slug join are the contract, and the DB-mode spec asserts the same facts through
 * the detail routes.
 */
describe('PrismaChatThreadRepository.pendingActions (S5b US-004)', () => {
  const createdAt = new Date('2026-10-23T09:00:00.000Z');
  const expiresAt = new Date('2026-10-24T09:00:00.000Z');

  const actionRow = (over: Record<string, unknown> = {}) => ({
    requestId: 'REQ1', tool: 'koda_add_comment', preview: 'Add a comment to KODA-1 "Fix login":\n\nhello', createdAt,
    request: { id: 'REQ1', projectId: 'P-web', status: 'pending', expiresAt }, ...over,
  });

  function repoWith(rows: Array<Record<string, unknown>>, projects: Array<{ id: string; slug: string }>) {
    const linkedFindMany = vi.fn(async () => rows);
    const projectFindMany = vi.fn(async () => projects);
    const prisma = { client: { assistantActionRequest: { findMany: linkedFindMany }, project: { findMany: projectFindMany } } } as never;
    const repo = new PrismaChatThreadRepository(prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService);
    return { repo, linkedFindMany, projectFindMany };
  }

  it('AC-1: reads linked pending requests in thread scope, oldest first, capped at MAX_PENDING_ACTIONS', async () => {
    const { repo, linkedFindMany } = repoWith([actionRow()], []);

    await repo.pendingActions({ kind: 'project', projectId: 'P-web' }, 'T');

    expect(linkedFindMany).toHaveBeenCalledWith({
      where: { threadId: 'T', request: { status: 'pending' }, thread: { projectId: 'P-web', kind: { not: 'WORKSPACE' } } },
      orderBy: [{ createdAt: 'asc' }, { requestId: 'asc' }],
      take: MAX_PENDING_ACTIONS,
      select: { requestId: true, tool: true, preview: true, createdAt: true, request: { select: { id: true, projectId: true, expiresAt: true } } },
    });
  });

  /**
   * M1: the thread fence lives in the query, not in a prior `get()`, so a caller that uses this repository method on
   * its own can never read a preview outside its scope.
   */
  it('M1: carries the workspace fence in the query, so only the owner\'s WORKSPACE thread matches', async () => {
    const { repo, linkedFindMany } = repoWith([actionRow()], [{ id: 'P-web', slug: 'web' }]);

    await repo.pendingActions({ kind: 'workspace', userId: 'U1' }, 'T');

    expect(linkedFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { threadId: 'T', request: { status: 'pending' }, thread: { createdById: 'U1', kind: 'WORKSPACE' } },
    }));
  });

  it('M1: a thread outside the caller\'s scope answers no previews, even with no prior get()', async () => {
    const linkedFindMany = vi.fn(async ({ where }: { where: { thread: { projectId?: string } } }) =>
      where.thread.projectId === 'P-other' ? [actionRow()] : []);
    const prisma = { client: { assistantActionRequest: { findMany: linkedFindMany } } } as never;
    const repo = new PrismaChatThreadRepository(prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService);

    expect(await repo.pendingActions({ kind: 'project', projectId: 'P-mine' }, 'T')).toEqual([]);
  });

  it('AC-2/AC-3: answers exactly the six entry fields with the slug of the project the action acts in', async () => {
    const { repo } = repoWith([actionRow()], [{ id: 'P-web', slug: 'web' }]);

    const [entry] = await repo.pendingActions({ kind: 'project', projectId: 'P-web' }, 'T');

    expect(entry).toEqual({
      id: 'REQ1', approvalId: 'REQ1', tool: 'koda_add_comment',
      preview: 'Add a comment to KODA-1 "Fix login":\n\nhello', projectSlug: 'web', expiresAt, createdAt,
    });
    expect(Object.keys(entry as object).sort()).toEqual(['approvalId', 'createdAt', 'expiresAt', 'id', 'preview', 'projectSlug', 'tool']);
  });

  it('AC-4: each entry carries the slug of its own request project', async () => {
    const { repo } = repoWith([
      actionRow({ requestId: 'REQ1', request: { id: 'REQ1', projectId: 'P-ops', status: 'pending', expiresAt } }),
      actionRow({ requestId: 'REQ2', request: { id: 'REQ2', projectId: 'P-web', status: 'pending', expiresAt } }),
    ], [{ id: 'P-ops', slug: 'ops' }, { id: 'P-web', slug: 'web' }]);

    const entries = await repo.pendingActions({ kind: 'project', projectId: 'P-ops' }, 'T');

    expect(entries.map((entry) => entry.projectSlug)).toEqual(['ops', 'web']);
  });

  it('AC-5: a thread with no pending request answers an empty array', async () => {
    const { repo } = repoWith([], []);
    expect(await repo.pendingActions({ kind: 'project', projectId: 'P-web' }, 'T')).toEqual([]);
  });

  it('uses the request id as both detail ids', async () => {
    const { repo } = repoWith([actionRow()], []);
    expect((await repo.pendingActions({ kind: 'project', projectId: 'P-web' }, 'T'))[0]).toMatchObject({ id: 'REQ1', approvalId: 'REQ1' });
  });
});

/**
 * US-001 AC-8/AC-9 — the WORKSPACE kind survives create(): the stored row's kind and projectId reach the record.
 * The `projectId` column is the thread's project (for a WORKSPACE thread, its home project).
 */
describe('PrismaChatThreadRepository.create on a WORKSPACE row (US-001)', () => {
  const workspaceRow = {
    id: 'T', projectId: 'P', kind: 'WORKSPACE', repoId: null, baseRef: null, feature: null, title: 'x', createdById: 'U',
    runnerId: null, backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: { toString: () => '5' },
    costUsd: { toString: () => '0' }, tokens: null, specPath: null, pendingQuestion: null, session: null,
    writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null,
    lastActivityAt: new Date(0), createdAt: new Date(0),
  };

  function repoOfCreatedRow(row: Record<string, unknown>): PrismaChatThreadRepository {
    const prisma = { client: { chatThread: { create: vi.fn(async () => row) } } } as never;
    return new PrismaChatThreadRepository(prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService);
  }

  const createWorkspace = (repo: PrismaChatThreadRepository) => repo.create({
    kind: 'WORKSPACE', projectId: 'P', repoId: null, baseRef: null, feature: null, title: 'x', createdById: 'U',
    backend: { kind: 'native' }, skills: [], maxCostUsd: '5', ticketId: null,
  });

  it('AC-8: create() returns kind WORKSPACE for a row stored with kind WORKSPACE', async () => {
    const thread = await createWorkspace(repoOfCreatedRow(workspaceRow));
    expect(thread.kind).toBe('WORKSPACE');
  });

  it('AC-9: create() returns the record projectId equal to the stored row projectId', async () => {
    const thread = await createWorkspace(repoOfCreatedRow(workspaceRow));
    expect(thread.projectId).toBe('P');
  });
});

/**
 * The stored instructions of a SESSION turn (S5b US-003 AC-10/AC-11 at the repository level, without a database): a
 * send whose repository context was resolved beforehand stores the brief block, and one without it stores exactly
 * today's instructions.
 */
describe('PrismaChatThreadRepository SESSION turn instructions (S5b US-003)', () => {
  const threadRow = (over: Record<string, unknown> = {}) => ({
    id: 'T', projectId: 'P', kind: 'REPO', repoId: 'R', baseRef: 'trunk', feature: 'f', title: 'x', createdById: 'U', runnerId: null,
    backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: new Prisma.Decimal(5),
    costUsd: new Prisma.Decimal(0), tokens: null, specPath: '.nax/features/f/spec.md', pendingQuestion: null, session: null,
    writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null,
    lastActivityAt: new Date(0), createdAt: new Date(0), ...over,
  });

  const messageRow = { id: 'M', threadId: 'T', seq: 1, jobId: null, turnId: null, role: 'user', authorUserId: 'U', clientMessageId: 'c1', content: 'hi', toolSummary: null, status: 'pending', errorReason: null, usage: null, costUsd: null, costSource: null, streamRound: null, streamRoundStart: null, createdAt: new Date(0) };

  /** A repository whose Prisma fake answers the send path: one thread row, no active job and a fresh message sequence. */
  function sendRepo(row: Record<string, unknown>) {
    const turnCreate = vi.fn(async (_args: unknown) => ({}));
    const projectFindUnique = vi.fn(async (_args: unknown) => ({ slug: 'sandbox', brief: 'Seeded brief' }));
    const repoFindUnique = vi.fn(async (_args: unknown) => ({ owner: 'acme', name: 'koda' }));
    const anchorFindFirst = vi.fn(async (_args: unknown) => ({ id: 'A', defaultBranch: 'trunk' }));
    const prisma = {
      client: {
        chatThread: {
          findFirst: vi.fn(async () => row), update: vi.fn(async () => row),
          findUniqueOrThrow: vi.fn(async () => ({ worktrees: row.worktrees ?? [] })),
        },
        chatMessage: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null), count: vi.fn(async () => 0), create: vi.fn(async () => messageRow), update: vi.fn(async () => messageRow) },
        fleetJob: { findFirst: vi.fn(async () => null) },
        fleetThreadTurn: { findFirst: vi.fn(async () => null), create: turnCreate },
        fleetRepo: { findUnique: repoFindUnique, findFirst: anchorFindFirst },
        project: { findUnique: projectFindUnique },
        assistantActionRequest: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
        threadOutcome: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
        $queryRaw: vi.fn(async () => [{ nextSeq: 1 }]),
      },
    };
    const jobs = { createJob: vi.fn(async () => ({ id: 'J', repoId: 'R', ref: 'trunk' })), appendEvent: vi.fn(async () => ({})) };
    const txManager = { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
    const repo = new PrismaChatThreadRepository(
      prisma as never, jobs as never, txManager as never, { record: vi.fn(async () => ({})) } as never, { placeJob: vi.fn(async () => undefined) } as never,
      { notify: vi.fn() } as never, { snapshot: vi.fn(async () => ({ match: () => null })) } as never, { threadsEnabled: true } as never,
      mockAuditRecorder, new ThreadEventBus(),
      mockPermissionService,
    );
    return { repo, turnCreate, projectFindUnique, repoFindUnique, anchorFindFirst, jobs };
  }

  const instructionsOf = (turnCreate: { mock: { calls: unknown[][] } }): string => {
    const args = turnCreate.mock.calls.at(-1)?.[0] as { data: { instructions: string } };
    return args.data.instructions;
  };

  it('WORKSPACE SESSION uses the anchor without reading any project brief or repository context', async () => {
    const { repo, turnCreate, projectFindUnique, repoFindUnique, jobs } = sendRepo(threadRow({ kind: 'WORKSPACE', repoId: null, baseRef: null, feature: null, specPath: null }));
    await repo.sendMessage({ scope: { kind: 'workspace', userId: 'U' }, threadId: 'T', userId: 'U', text: 'hi', clientMessageId: 'c1', repoContext: 'must be ignored' });
    expect(jobs.createJob).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'P', repoId: 'A', ref: 'trunk', command: 'THREAD', feature: 'thread-T' }));
    expect(projectFindUnique).not.toHaveBeenCalled();
    expect(repoFindUnique).not.toHaveBeenCalled();
    expect(instructionsOf(turnCreate)).toMatch(/^You are a brainstorming partner in a koda workspace thread\./);
    expect(instructionsOf(turnCreate)).not.toContain('must be ignored');
  });

  it('US-003 AC-10: a PROJECT SESSION turn stores the project brief and the anchor repository section after the role line', async () => {
    const { repo, turnCreate, anchorFindFirst, projectFindUnique } = sendRepo(threadRow({ kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null }));

    await repo.sendMessage({ scope: { kind: 'project', projectId: 'P' }, threadId: 'T', userId: 'U', text: 'hi', clientMessageId: 'c1', repoContext: 'Repository context: unavailable (no installation)' });

    expect(anchorFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { projectId: 'P' } }));
    expect(projectFindUnique).toHaveBeenCalledWith({ where: { id: 'P' }, select: { slug: true, brief: true } });
    expect(instructionsOf(turnCreate).split('\n').slice(1, 4))
      .toEqual(['Project brief:', 'Seeded brief', 'Repository context: unavailable (no installation)']);
    expect(turnCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'SESSION' }) });
  });

  it('PROJECT SESSION snapshots open worktrees alongside its project brief', async () => {
    const { repo, turnCreate } = sendRepo(threadRow({
      kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null,
      worktrees: [
        { feature: 'app-feature', repo: { owner: 'acme', name: 'app' } },
        { feature: 'lib-feature', repo: { owner: 'acme', name: 'lib' } },
      ],
    }));

    await repo.sendMessage({ scope: { kind: 'project', projectId: 'P' }, threadId: 'T', userId: 'U', text: 'hi', clientMessageId: 'c1', repoContext: 'Repository context: unavailable (no installation)' });

    const instructions = instructionsOf(turnCreate);
    expect(instructions).toContain('Seeded brief');
    expect(instructions).toContain('acme/app on feat/app-feature at worktrees/acme/app');
    expect(instructions).toContain('acme/lib on feat/lib-feature at worktrees/acme/lib');
    expect(instructions).toContain('koda_open_worktree');
  });

  it.each(['read', 'ask', 'full'] as const)('snapshots %s instructions with the turn mode for native and ACP sessions', async (mode) => {
    for (const backend of [{ kind: 'native' }, { kind: 'acp', agent: 'cursor' }]) {
      const { repo, turnCreate } = sendRepo(threadRow({ mode, backend }));
      await repo.sendMessage({ scope: { kind: 'project', projectId: 'P' }, threadId: 'T', userId: 'U', text: 'hi', clientMessageId: 'c1' });

      expect(turnCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'SESSION', mode, backend }) });
      const text = instructionsOf(turnCreate);
      if (mode === 'read') {
        expect(text).toContain('You have no shell and no web access.');
      } else {
        expect(text).toContain('You are a coding partner');
        expect(text).toContain('run shell commands');
        expect(text).not.toContain('You have no shell');
        expect(text).toContain(mode === 'ask' ? 'wait for approval' : 'without approval prompts');
      }
    }
  });

  it('US-003 AC-11: a REPO SESSION turn stores the project brief as lines two and three', async () => {
    const { repo, turnCreate, projectFindUnique, repoFindUnique } = sendRepo(threadRow());

    await repo.sendMessage({ scope: { kind: 'project', projectId: 'P' }, threadId: 'T', userId: 'U', text: 'hi', clientMessageId: 'c1', repoContext: 'Repository context: unavailable (no context file)' });

    expect(repoFindUnique).toHaveBeenCalledWith({ where: { id: 'R' }, select: { owner: true, name: true } });
    expect(projectFindUnique).toHaveBeenCalledWith({ where: { id: 'P' }, select: { brief: true } });
    expect(instructionsOf(turnCreate).split('\n').slice(1, 3)).toEqual(['Project brief:', 'Seeded brief']);
  });

  it('US-003: a SESSION send without a repository context stores exactly today\'s instructions and no project brief read', async () => {
    const { repo, turnCreate, projectFindUnique } = sendRepo(threadRow());

    await repo.sendMessage({ scope: { kind: 'project', projectId: 'P' }, threadId: 'T', userId: 'U', text: 'hi', clientMessageId: 'c1' });

    expect(projectFindUnique).not.toHaveBeenCalled();
    expect(instructionsOf(turnCreate).split('\n')).not.toContain('Project brief:');
  });

  it('US-003: a null project brief renders (none) under the header', async () => {
    const { repo, turnCreate, projectFindUnique } = sendRepo(threadRow());
    projectFindUnique.mockResolvedValueOnce({ slug: 'sandbox', brief: null } as never);

    await repo.sendMessage({ scope: { kind: 'project', projectId: 'P' }, threadId: 'T', userId: 'U', text: 'hi', clientMessageId: 'c1', repoContext: 'Repository context: unavailable (no context file)' });

    expect(instructionsOf(turnCreate).split('\n').slice(1, 4))
      .toEqual(['Project brief:', '(none)', 'Repository context: unavailable (no context file)']);
  });
});

/**
 * 2aw-D3 — the outcome hand-off inside `sendMessage`, without a database: the thread's undelivered terminal actions
 * are selected in age order, marked delivered on the new message and their notes are handed to the runner path in the
 * `THREAD_INPUT` text of a live send. A new-turn send marks them the same way (its assign text is US-001's, pinned
 * over PG); a duplicate `clientMessageId` and a refused send deliver nothing.
 *
 * `pendingStore()` is a small in-memory `pendingAction` double of the two operations the hand-off uses: `findMany`
 * applies the status/`deliveredAt` filter, the age order and `take`, and `updateMany` writes the markers onto the rows
 * it holds — so the selection, the marking and the resulting text are all observable without PG.
 */
describe('PrismaChatThreadRepository.sendMessage outcome hand-off (2aw US-002)', () => {
  interface StoredAction {
    id: string; threadId: string; tool: string; status: string; result: string | null;
    deliveredAt: Date | null; deliveredMessageId: string | null; createdAt: Date;
  }

  const action = (over: Partial<StoredAction> & { id: string }): StoredAction => ({
    threadId: 'T', tool: 'koda_add_comment', status: 'EXECUTED', result: 'done',
    deliveredAt: null, deliveredMessageId: null, createdAt: new Date('2026-01-01T00:00:00.000Z'), ...over,
  });

  /** Maps the legacy-shaped fixture fields to ApprovalRequest's lowercase status/result contract. */
  const requestStatus = (status: string) => status.toLowerCase();
  const requestResult = (a: StoredAction): unknown => a.status === 'EXECUTED' ? { text: a.result ?? '' } : a.result;
  const noteOf = (a: StoredAction): string => requestOutcomeNote({
    requestId: a.id, tool: a.tool, status: requestStatus(a.status) as ApprovalRequestStatus, result: requestResult(a),
  });

  /** AssistantActionRequest link delegate; request status/result are read through the joined request. */
  function pendingStore(rows: readonly StoredAction[]) {
    const all = [...rows];
    const findMany = vi.fn(async (args: {
      where: { threadId: string; deliveredAt: null; request: { status: { in: string[] } } };
      orderBy: readonly unknown[]; take: number;
    }) => all
      .filter((row) => row.threadId === args.where.threadId && args.where.request.status.in.includes(requestStatus(row.status)) && row.deliveredAt === null)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, args.take)
      .map((row) => ({ requestId: row.id, tool: row.tool, request: { status: requestStatus(row.status), result: requestResult(row) } })));
    const updateMany = vi.fn(async (args: {
      where: { requestId: { in: string[] }; deliveredAt: null }; data: { deliveredAt: Date; deliveredMessageId: string };
    }) => {
      let count = 0;
      for (const row of all) {
        if (args.where.requestId.in.includes(row.id) && row.deliveredAt === null) {
          row.deliveredAt = args.data.deliveredAt;
          row.deliveredMessageId = args.data.deliveredMessageId;
          count += 1;
        }
      }
      return { count };
    });
    return { all, findMany, updateMany };
  }

  const threadRow = (over: Record<string, unknown> = {}) => ({
    id: 'T', projectId: 'P', kind: 'REPO', repoId: 'R', baseRef: 'trunk', feature: 'f', title: 'x', createdById: 'U',
    runnerId: 'R', backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: new Prisma.Decimal(5),
    costUsd: new Prisma.Decimal(0), tokens: null, specPath: '.nax/features/f/spec.md', pendingQuestion: null, session: null,
    writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null,
    lastActivityAt: new Date(0), createdAt: new Date(0), ...over,
  });

  /**
   * thread-pipeline-awareness US-005: a `ThreadOutcome` ledger row as the delivery reads it — its own note text and
   * its own delivery marks. `outcomeStore()` is the threadOutcome counterpart of `pendingStore()`: the same queue of
   * undelivered text, the same oldest-first order and the same once-only marking, so the merged hand-off is
   * observable without PG.
   */
  interface StoredOutcome {
    id: string; threadId: string; content: string;
    deliveredAt: Date | null; deliveredMessageId: string | null; createdAt: Date;
  }

  const outcome = (over: Partial<StoredOutcome> & { id: string }): StoredOutcome => ({
    threadId: 'T', content: 'Job j1 (RUN f in acme/app) ended FAILED, reason "boom". Cost $0.',
    deliveredAt: null, deliveredMessageId: null, createdAt: new Date('2026-01-01T00:00:00.000Z'), ...over,
  });

  function outcomeStore(rows: readonly StoredOutcome[]) {
    const all = [...rows];
    const findMany = vi.fn(async (args: {
      where: { threadId: string; deliveredAt: null }; orderBy: readonly unknown[]; take: number;
    }) => all
      .filter((row) => row.threadId === args.where.threadId && row.deliveredAt === null)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, args.take)
      .map((row) => ({ id: row.id, content: row.content })));
    const updateMany = vi.fn(async (args: {
      where: { id: { in: string[] }; deliveredAt: null }; data: { deliveredAt: Date; deliveredMessageId: string };
    }) => {
      let count = 0;
      for (const row of all) {
        if (args.where.id.in.includes(row.id) && row.deliveredAt === null) {
          row.deliveredAt = args.data.deliveredAt;
          row.deliveredMessageId = args.data.deliveredMessageId;
          count += 1;
        }
      }
      return { count };
    });
    return { all, findMany, updateMany };
  }

  /**
   * A repository driving one send. `live` queues a `THREAD_INPUT` on a RUNNING SESSION job instead of creating a
   * turn; `inFlight` makes the refusal gate see a `pending` message (a turn really running) and `waiting` gives the
   * thread a queued `waiting` message; `threads: false` turns the S5a kill switch off (the state every test run boots
   * with, and the reason `assistant-action-send-delivery.integration.spec.ts` sets `FLEET_THREADS_ENABLED=true`). The
   * message fake keeps a clientMessageId set, so a repeated id answers the duplicate the way the unique index would.
   *
   * The runner's stored capabilities carry no `threadSteer`, so a send into a running turn is stored `waiting` here —
   * the steering branch is covered over PG by `thread-steer-send.integration.spec.ts`.
   */
  function deliveryRepo(opts: { actions?: readonly StoredAction[]; outcomes?: readonly StoredOutcome[]; live?: boolean; thread?: Record<string, unknown>; inFlight?: boolean; waiting?: boolean; threads?: boolean } = {}) {
    const store = pendingStore(opts.actions ?? []);
    const outcomes = outcomeStore(opts.outcomes ?? []);
    const thread = threadRow(opts.thread);
    const job = { id: 'J', state: 'RUNNING', runnerId: 'R', leaseEpoch: 4, command: 'THREAD', threadTurn: { action: 'SESSION' }, requestedById: 'U', requestedByType: 'USER' };
    const created = new Map<string, Record<string, unknown>>();
    const messageCreate = vi.fn(async (args: { data: { content: string; clientMessageId: string; status: string } }) => {
      const createdRow = {
        id: 'M', threadId: 'T', seq: 2, jobId: null, turnId: null, role: 'user', authorUserId: 'U',
        clientMessageId: args.data.clientMessageId, content: args.data.content, toolSummary: null, status: args.data.status,
        errorReason: null, usage: null, costUsd: null, costSource: null, streamRound: null, streamRoundStart: null, createdAt: new Date(0),
      };
      created.set(args.data.clientMessageId, createdRow);
      return createdRow;
    });
    /** The refusal and steer queries ask by status list; each answers the message this fixture stores for it. */
    const chatMessageFindFirst = vi.fn(async (args: { where?: { status?: { in?: string[] } } }) => {
      const statuses = args?.where?.status?.in ?? [];
      if (statuses.includes('pending') && opts.inFlight) return { id: 'PENDING' };
      if (statuses.includes('waiting') && opts.waiting) return { id: 'WAITING' };
      return null;
    });
    const chatMessageCount = vi.fn(async (_args: unknown) => (opts.waiting ? 1 : 0));
    const commandCreate = vi.fn(async (_args: unknown) => ({}));
    const jobCreate = vi.fn(async (_args: unknown) => ({ id: 'J2', repoId: 'R', ref: 'trunk' }));
    const prisma = {
      client: {
        chatThread: { findFirst: vi.fn(async () => thread), update: vi.fn(async () => ({})) },
        chatMessage: {
          findUnique: vi.fn(async (args: { where: { threadId_clientMessageId: { clientMessageId: string } } }) =>
            created.get(args.where.threadId_clientMessageId.clientMessageId) ?? null),
          findFirst: chatMessageFindFirst,
          count: chatMessageCount,
          create: messageCreate, update: vi.fn(async () => ({})),
        },
        fleetJob: { findFirst: vi.fn(async () => (opts.live ? job : null)) },
        fleetThreadTurn: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({})) },
        fleetRepo: { findUnique: vi.fn(async () => ({ owner: 'acme', name: 'koda' })), findFirst: vi.fn(async () => ({ id: 'A', defaultBranch: 'trunk' })) },
        project: { findUnique: vi.fn(async () => ({ slug: 'sandbox', brief: null })) },
        runner: { findUnique: vi.fn(async () => ({ lastSeenAt: new Date(), protocolVersion: 5, capabilities: {} })) },
        fleetCommand: { findFirst: vi.fn(async () => null) },
        assistantActionRequest: { findMany: store.findMany, updateMany: store.updateMany },
        threadOutcome: { findMany: outcomes.findMany, updateMany: outcomes.updateMany },
        $queryRaw: vi.fn(async () => [{ nextSeq: 2 }]),
      },
    };
    const jobs = {
      createJob: jobCreate, appendEvent: vi.fn(async () => ({})), createCommand: commandCreate,
      lockById: vi.fn(async () => undefined),
    };
    /**
     * `txManager.run` calls through, and undoes the delivery markers when the callback throws: the real transaction
     * rolls its writes back, which is what keeps a turn that fails after the hand-off from leaving a note delivered.
     */
    const txRun = vi.fn(async (fn: () => Promise<unknown>) => {
      const before = new Map(store.all.map((row) => [row.id, { deliveredAt: row.deliveredAt, deliveredMessageId: row.deliveredMessageId }]));
      const outcomeBefore = new Map(outcomes.all.map((row) => [row.id, { deliveredAt: row.deliveredAt, deliveredMessageId: row.deliveredMessageId }]));
      try {
        return await fn();
      } catch (error) {
        for (const row of store.all) {
          const previous = before.get(row.id);
          if (previous) {
            row.deliveredAt = previous.deliveredAt;
            row.deliveredMessageId = previous.deliveredMessageId;
          }
        }
        for (const row of outcomes.all) {
          const previous = outcomeBefore.get(row.id);
          if (previous) {
            row.deliveredAt = previous.deliveredAt;
            row.deliveredMessageId = previous.deliveredMessageId;
          }
        }
        throw error;
      }
    });
    const repo = new PrismaChatThreadRepository(
      prisma as never, jobs as never, { run: txRun } as never,
      { record: vi.fn(async () => ({})) } as never, { placeJob: vi.fn(async () => undefined) } as never,
      { notify: vi.fn() } as never, { snapshot: vi.fn(async () => ({ match: () => null })) } as never, { threadsEnabled: opts.threads ?? true, runnerOfflineSec: 90 } as never,
      mockAuditRecorder, new ThreadEventBus(),
      mockPermissionService,
    );
    return { repo, store, outcomes, jobs, messageCreate, commandCreate, jobCreate };
  }

  const send = (repo: PrismaChatThreadRepository, text: string, clientMessageId = 'c1') =>
    repo.sendMessage({ scope: { kind: 'project', projectId: 'P' }, threadId: 'T', userId: 'U', text, clientMessageId });

  const payloadTexts = (commandCreate: { mock: { calls: unknown[][] } }): string[] =>
    commandCreate.mock.calls.map((call) => (call[0] as { payload: { text: string } }).payload.text);

  it('AC-1: a live send queues a THREAD_INPUT whose text is the note block above the user text', async () => {
    const executed = action({ id: 'A1', status: 'EXECUTED', result: 'done' });
    const { repo, commandCreate } = deliveryRepo({ actions: [executed], live: true });

    await send(repo, 'hello');

    const expected = `${DELIVERY_HEADER}\n${noteOf(executed)}\n\nhello`;
    expect(commandCreate).toHaveBeenCalledWith({
      runnerId: 'R', jobId: 'J', type: 'THREAD_INPUT', leaseEpoch: 4, payload: { messageId: 'M', text: expected },
    });
    // The expected text is exactly what US-001's delivery helper answers for that one note.
    expect(deliveryText([noteOf(executed)], 'hello', THREAD_LIMITS.messageMaxBytes)).toEqual({ text: expected, delivered: 1 });
  });

  it('AC-2/AC-3: the send marks the action delivered at now, naming the new message', async () => {
    const executed = action({ id: 'A1' });
    const { repo, store } = deliveryRepo({ actions: [executed], live: true });

    await send(repo, 'hello');

    expect(store.updateMany).toHaveBeenCalledTimes(1);
    expect(store.updateMany).toHaveBeenCalledWith({
      where: { requestId: { in: ['A1'] }, deliveredAt: null }, data: { deliveredAt: expect.any(Date), deliveredMessageId: 'M' },
    });
    expect(executed.deliveredAt).not.toBeNull();
    expect(executed.deliveredMessageId).toBe('M');
  });

  it('AC-4: the stored user message keeps the plain text', async () => {
    const { repo, messageCreate } = deliveryRepo({ actions: [action({ id: 'A1' })], live: true });

    const result = await send(repo, 'hello');

    expect(messageCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ content: 'hello' }) });
    expect(result.message.content).toBe('hello');
  });

  it('AC-5: a second send after the first turn ended delivers nothing again', async () => {
    const executed = action({ id: 'A1' });
    const { repo, commandCreate, store } = deliveryRepo({ actions: [executed], live: true });

    await send(repo, 'hello');
    // The first message reached a terminal status, so the second send is not a turn in flight.
    await send(repo, 'again', 'c2');

    expect(payloadTexts(commandCreate)).toEqual([`${DELIVERY_HEADER}\n${noteOf(executed)}\n\nhello`, 'again']);
    expect(store.updateMany).toHaveBeenCalledTimes(1);
  });

  it('AC-6: a PENDING action stays undelivered and is never even read as deliverable', async () => {
    const pending = action({ id: 'A1', status: 'PENDING', result: null });
    // A terminal neighbour proves the filter picks notes rather than nothing at all.
    const executed = action({ id: 'A2', createdAt: new Date('2026-01-01T00:01:00.000Z') });
    const { repo, store, commandCreate } = deliveryRepo({ actions: [pending, executed], live: true });

    await send(repo, 'hello');

    expect(store.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { threadId: 'T', deliveredAt: null, request: { status: { in: [...DELIVERABLE_STATUSES] } } },
    }));
    expect(pending.deliveredAt).toBeNull();
    expect(pending.deliveredMessageId).toBeNull();
    expect(executed.deliveredMessageId).toBe('M');
    expect(store.updateMany).toHaveBeenCalledWith({ where: { requestId: { in: ['A2'] }, deliveredAt: null }, data: expect.anything() });
    expect(payloadTexts(commandCreate)).toEqual([`${DELIVERY_HEADER}\n${noteOf(executed)}\n\nhello`]);
  });

  it('AC-7: an APPROVED action stays undelivered', async () => {
    const approved = action({ id: 'A1', status: 'APPROVED', result: null });
    const executed = action({ id: 'A2', createdAt: new Date('2026-01-01T00:01:00.000Z') });
    const { repo, store, commandCreate } = deliveryRepo({ actions: [approved, executed], live: true });

    await send(repo, 'hello');

    expect(approved.deliveredAt).toBeNull();
    expect(approved.deliveredMessageId).toBeNull();
    expect(executed.deliveredMessageId).toBe('M');
    expect(store.updateMany).toHaveBeenCalledWith({ where: { requestId: { in: ['A2'] }, deliveredAt: null }, data: expect.anything() });
    expect(payloadTexts(commandCreate)).toEqual([`${DELIVERY_HEADER}\n${noteOf(executed)}\n\nhello`]);
  });

  it('AC-8: a terminal action of another thread stays undelivered', async () => {
    const elsewhere = action({ id: 'A9', threadId: 'T2' });
    const { repo, store } = deliveryRepo({ actions: [action({ id: 'A1' }), elsewhere], live: true });

    await send(repo, 'hello');

    expect(store.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ threadId: 'T' }) }));
    expect(elsewhere.deliveredAt).toBeNull();
    expect(store.updateMany).toHaveBeenCalledWith({ where: { requestId: { in: ['A1'] }, deliveredAt: null }, data: expect.anything() });
  });

  it('AC-9/AC-10: the 20 oldest notes go in age order and the newest of 21 stays undelivered', async () => {
    const many = Array.from({ length: 21 }, (_unused, i) => action({
      id: `A${String(i).padStart(2, '0')}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
    }));
    const { repo, store } = deliveryRepo({ actions: many, live: true });

    await send(repo, 'hello');

    expect(store.all.filter((row) => row.deliveredAt !== null)).toHaveLength(20);
    // `A20` has the latest createdAt, so it is the one that did not fit the cap.
    expect(store.all.filter((row) => row.deliveredAt === null).map((row) => row.id)).toEqual(['A20']);
    expect(store.findMany).toHaveBeenCalledWith(expect.objectContaining({
      orderBy: [{ createdAt: 'asc' }, { requestId: 'asc' }], take: 20,
    }));
  });

  it('AC-11: a note that does not fit the byte budget stays undelivered', async () => {
    const first = action({ id: 'A1', createdAt: new Date('2026-01-01T00:00:00.000Z'), result: 'ok' });
    const second = action({ id: 'A2', createdAt: new Date('2026-01-01T00:01:00.000Z'), result: 'ok' });
    const { repo, commandCreate } = deliveryRepo({ actions: [first, second], live: true });
    const notes = [noteOf(first), noteOf(second)];
    const oneNote = `${DELIVERY_HEADER}\n${notes[0]}\n\n`;
    // The user text is sized with the delivery helper: the whole text fills the budget with one note only.
    const text = 'x'.repeat(THREAD_LIMITS.messageMaxBytes - Buffer.byteLength(oneNote, 'utf8'));

    expect(deliveryText(notes, text, THREAD_LIMITS.messageMaxBytes)).toEqual({ text: oneNote + text, delivered: 1 });
    await send(repo, text);

    expect(first.deliveredAt).not.toBeNull();
    expect(second.deliveredAt).toBeNull();
    expect(second.deliveredMessageId).toBeNull();
    expect(payloadTexts(commandCreate)).toEqual([oneNote + text]);
  });

  it('AC-12: a duplicate clientMessageId delivers nothing, an action created between the sends included', async () => {
    const { repo, store, commandCreate } = deliveryRepo({ actions: [action({ id: 'A1' })], live: true });

    const first = await send(repo, 'hello', 'c1');
    const later = action({ id: 'A2', createdAt: new Date('2026-01-02T00:00:00.000Z') });
    store.all.push(later);
    const second = await send(repo, 'hello', 'c1');

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(later.deliveredAt).toBeNull();
    expect(later.deliveredMessageId).toBeNull();
    expect(commandCreate).toHaveBeenCalledTimes(1);
  });

  it('AC-13/AC-14: a new-turn send marks the action on the new message and creates the turn', async () => {
    const rejected = action({ id: 'A1', status: 'REJECTED', result: null });
    const { repo, jobCreate, commandCreate } = deliveryRepo({ actions: [rejected], live: false, thread: { runnerId: null } });

    const result = await send(repo, 'hi');

    expect(result).toMatchObject({ jobId: 'J2', deduplicated: false });
    expect(jobCreate).toHaveBeenCalledTimes(1);
    expect(commandCreate).not.toHaveBeenCalled();
    expect(rejected.deliveredAt).not.toBeNull();
    expect(rejected.deliveredMessageId).toBe('M');
  });

  /**
   * thread-steer US-002: a send into a running turn no longer refuses — it is stored `waiting` here (the runner in
   * this fixture advertises no `threadSteer`) and still delivers nothing: the note rides the message that starts the
   * turn. The refusal side of this AC is covered by the threads kill switch and the archived/cost-cap cases.
   */
  it('AC-15/AC-16: a send that starts no turn delivers nothing at all', async () => {
    const executed = action({ id: 'A1' });
    const { repo, store, messageCreate, commandCreate } = deliveryRepo({ actions: [executed], live: true, inFlight: true });

    const result = await send(repo, 'hello');

    expect(result).toMatchObject({ jobId: null, deduplicated: false, message: { status: 'waiting' } });
    expect(messageCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ status: 'waiting', content: 'hello' }) });
    expect(store.findMany).not.toHaveBeenCalled();
    expect(store.updateMany).not.toHaveBeenCalled();
    expect(commandCreate).not.toHaveBeenCalled();
    expect(executed.deliveredAt).toBeNull();
    expect(executed.deliveredMessageId).toBeNull();
  });

  /**
   * The kill switch every test run boots with (FLEET_THREADS_ENABLED unset): the send is refused before the hand-off,
   * so the PG spec has to turn threads on to reach the delivery at all — this is the unit-level analogue of the
   * `threads.disabled` a DB run without that flag answers.
   */
  it('a send with the threads kill switch off delivers nothing', async () => {
    const executed = action({ id: 'A1' });
    const { repo, store, messageCreate, commandCreate } = deliveryRepo({ actions: [executed], live: true, threads: false });

    await expect(send(repo, 'hello')).rejects.toMatchObject({ prefix: 'threads.disabled' });

    expect(messageCreate).not.toHaveBeenCalled();
    expect(store.updateMany).not.toHaveBeenCalled();
    expect(commandCreate).not.toHaveBeenCalled();
    expect(executed.deliveredAt).toBeNull();
  });

  /**
   * The line this story runs on: a new-turn row that the turn factory refuses (a REPO thread without its `specPath`,
   * the shape a hand-written DB seed gets wrong) throws *after* the notes were marked, inside the same transaction.
   * The marking was written — and the rollback leaves the note undelivered, so the next send hands it over again.
   */
  it('a mid-transaction failure rolls the hand-off back with the turn it belongs to', async () => {
    const rejected = action({ id: 'A1', status: 'REJECTED', result: null });
    const { repo, store, jobCreate } = deliveryRepo({ actions: [rejected], live: false, thread: { runnerId: null, specPath: null } });

    await expect(send(repo, 'hi')).rejects.toThrow('REPO thread is missing creation fields');

    expect(store.updateMany).toHaveBeenCalledTimes(1);
    expect(jobCreate).not.toHaveBeenCalled();
    expect(rejected.deliveredAt).toBeNull();
    expect(rejected.deliveredMessageId).toBeNull();
  });

  /**
   * thread-pipeline-awareness US-005: the ledger joins the hand-off. An undelivered outcome row's own text rides the
   * same delivery text after the action notes, oldest first, and is marked on the same message.
   */
  it('US-005: an undelivered outcome note rides the delivery text after the action notes and is marked once', async () => {
    const executed = action({ id: 'A1', createdAt: new Date('2026-01-01T00:00:00.000Z') });
    const ledger = outcome({ id: 'O1', content: 'Job j1 (RUN f in acme/app) ended FAILED. Cost $0.' });
    const { repo, outcomes, commandCreate } = deliveryRepo({ actions: [executed], outcomes: [ledger], live: true });

    await send(repo, 'hello');

    expect(payloadTexts(commandCreate)).toEqual([`${DELIVERY_HEADER}\n${noteOf(executed)}\n${ledger.content}\n\nhello`]);
    expect(ledger.deliveredMessageId).toBe('M');
    expect(outcomes.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['O1'] }, deliveredAt: null }, data: { deliveredAt: expect.any(Date), deliveredMessageId: 'M' },
    });
  });

  /**
   * US-005 AC-8 (the preservation half): with no undelivered outcome rows the hand-off is exactly US-001's — the
   * action notes alone, in age order, above the user text, through `deliveryText`. The ledger is still read: that
   * read is what makes the outcome table part of the same hand-off.
   */
  it('US-005 AC-8: with no undelivered outcome rows the delivered text is deliveryText of the action notes alone', async () => {
    const executed = action({ id: 'A1', result: 'done' });
    const { repo, outcomes, commandCreate } = deliveryRepo({ actions: [executed], live: true });

    await send(repo, 'hello');

    const expected = deliveryText([noteOf(executed)], 'hello', THREAD_LIMITS.messageMaxBytes);
    expect(expected.delivered).toBe(1);
    expect(payloadTexts(commandCreate)).toEqual([expected.text]);
    expect(outcomes.findMany).toHaveBeenCalledWith({
      where: { threadId: 'T', deliveredAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: MAX_DELIVERED_NOTES - 1, select: { id: true, content: true },
    });
    expect(outcomes.updateMany).not.toHaveBeenCalled();
  });

  it('US-005 AC-8: the outcome read takes only what the action links left of the 20 notes', async () => {
    const many = Array.from({ length: 15 }, (_unused, i) => action({
      id: `A${String(i).padStart(2, '0')}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
    }));
    const { repo, outcomes } = deliveryRepo({ actions: many, outcomes: [outcome({ id: 'O1' })], live: true });

    await send(repo, 'hello');

    expect(outcomes.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: MAX_DELIVERED_NOTES - 15 }));
  });

  /**
   * US-005: the byte budget bounds the ledger too. The first outcome note that does not fit stops the list, and only
   * the delivered prefix is marked — a later send hands the rest over.
   */
  it('US-005: an outcome note that does not fit the byte budget stays undelivered', async () => {
    const first = outcome({ id: 'O1', content: 'first note', createdAt: new Date('2026-01-01T00:00:00.000Z') });
    const second = outcome({ id: 'O2', content: 'second note', createdAt: new Date('2026-01-01T00:01:00.000Z') });
    const { repo, outcomes, commandCreate } = deliveryRepo({ outcomes: [first, second], live: true });
    const oneNote = `${DELIVERY_HEADER}\n${first.content}\n\n`;
    // The user text is sized with the delivery helper: the whole text fills the budget with one note only.
    const text = 'x'.repeat(THREAD_LIMITS.messageMaxBytes - Buffer.byteLength(oneNote, 'utf8'));

    expect(deliveryText([first.content, second.content], text, THREAD_LIMITS.messageMaxBytes)).toEqual({ text: oneNote + text, delivered: 1 });
    await send(repo, text);

    expect(first.deliveredAt).not.toBeNull();
    expect(second.deliveredAt).toBeNull();
    expect(outcomes.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['O1'] }, deliveredAt: null }, data: { deliveredAt: expect.any(Date), deliveredMessageId: 'M' },
    });
    expect(payloadTexts(commandCreate)).toEqual([oneNote + text]);
  });
});

/**
 * #436: a send is judged the way its turn will be placed. A pinned thread (runnerId) is judged against that runner alone,
 * and with `enabledOnly` a disabled pinned runner counts as unserved even if it offers the backend; an unpinned need, or
 * a pinned runner that no longer exists, is judged against the fleet.
 */
describe('PrismaChatThreadRepository.threadServeMisfit pinned runner (#436)', () => {
  const caps = (models: string[]) => ({ projectThreads: true, workspaceThreads: true, threadBackends: { native: models, acp: [] } });
  const need = { backend: { kind: 'native' as const, model: 'm' }, kind: 'PROJECT' as const, mode: 'read' as const };
  const repoWith = (rows: Array<{ id: string; enabled: boolean; capabilities: unknown }>) => {
    const findMany = vi.fn(async (args: { where: { id?: string; enabled?: boolean } }) =>
      rows.filter((r) => (args.where.id ? r.id === args.where.id : r.enabled)));
    const repo = new PrismaChatThreadRepository(
      { client: { runner: { findMany } } } as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      { threadsEnabled: true } as never, mockAuditRecorder, new ThreadEventBus(),
 mockPermissionService,
    );
    return repo;
  };
  const R1 = (models: string[], enabled = true) => ({ id: 'r1', enabled, capabilities: caps(models) });
  const R2 = { id: 'r2', enabled: true, capabilities: caps(['m']) };

  it('refuses a cross-runner ACP combination at creation and respects pins on later sends', async () => {
    const candidate = (id: string, model: string, effort: string) => ({
      id, enabled: true, capabilities: {
        projectThreads: true,
        threadBackends: { native: [], acp: ['codex'], acpOffers: [
          { agent: 'codex', launchable: true, loggedIn: true, models: [model], efforts: [effort] },
        ] },
      },
    });
    const backend = { kind: 'acp' as const, agent: 'codex' as const, model: 'a', effort: 'high' };
    const fleet = [candidate('r1', 'a', 'low'), candidate('r2', 'b', 'high')];
    await expect(repoWith(fleet).threadServeMisfit({ ...need, backend })).resolves.toBe('thread_backend');
    fleet.push(candidate('r3', 'a', 'high'));
    await expect(repoWith(fleet).threadServeMisfit({ ...need, backend })).resolves.toBeNull();
    await expect(repoWith(fleet).threadServeMisfit({ ...need, backend, runnerId: 'r1' })).resolves.toBe('thread_backend');
  });

  it('refuses when the pinned runner dropped the backend although another runner offers it', async () => {
    await expect(repoWith([R1(['x']), R2]).threadServeMisfit({ ...need, runnerId: 'r1' })).resolves.toBe('thread_backend');
  });

  it('allows when the pinned runner still serves the thread', async () => {
    await expect(repoWith([R1(['m']), R2]).threadServeMisfit({ ...need, runnerId: 'r1' })).resolves.toBeNull();
  });

  it('with enabledOnly, a disabled pinned runner that offers the backend is unserved', async () => {
    await expect(repoWith([R1(['m'], false), R2]).threadServeMisfit({ ...need, runnerId: 'r1', enabledOnly: true })).resolves.toBe('thread_backend');
  });

  it('without enabledOnly (mode change), a disabled pinned runner is still judged by capability alone', async () => {
    await expect(repoWith([R1(['m'], false), R2]).threadServeMisfit({ ...need, runnerId: 'r1' })).resolves.toBeNull();
  });

  it('a pinned runner that no longer exists falls back to the fleet', async () => {
    await expect(repoWith([R2]).threadServeMisfit({ ...need, runnerId: 'gone', enabledOnly: true })).resolves.toBeNull();
    await expect(repoWith([R1(['x'])]).threadServeMisfit({ ...need, runnerId: 'gone', enabledOnly: true })).resolves.toBe('thread_backend');
  });

  it('an unpinned need is judged against the fleet', async () => {
    await expect(repoWith([R1(['x']), R2]).threadServeMisfit(need)).resolves.toBeNull();
  });

  it('no thread-capable runner enrolled is not judged', async () => {
    await expect(repoWith([]).threadServeMisfit({ ...need, runnerId: null })).resolves.toBeNull();
  });
});

/**
 * thread-publish-pr US-005: the two repository reads/writes the PR review listener uses. `prContext` reads the
 * repo row on its own, so a thread whose repo was deleted answers `repoId: null` instead of another repo's
 * settings, and `recordPrReview` stores the outcome on the thread row.
 */
describe('PrismaChatThreadRepository PR review context and bookkeeping (thread-publish-pr US-005)', () => {
  function build(thread: object | null, repo: object | null = null, txManagerArg?: { run: ReturnType<typeof vi.fn> }) {
    const chatThread = {
      findUnique: vi.fn(async () => thread),
      updateMany: vi.fn(async () => ({ count: 1 })),
    };
    const fleetRepo = { findUnique: vi.fn(async () => repo) };
    const threadWorktree = { findMany: vi.fn(async () => [{ id: 'W', threadId: 'T', repoId: 'R' }]), updateMany: vi.fn(async () => ({ count: 1 })) };
    const txManager = txManagerArg ?? { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
    const prisma = { client: { chatThread, fleetRepo, threadWorktree } };
    const repository = new PrismaChatThreadRepository(
      prisma as never, {} as never, txManager as never, {} as never, {} as never, {} as never, {} as never,
      { threadsEnabled: true } as never, mockAuditRecorder, new ThreadEventBus(),
 mockPermissionService,
    );
    return { repository, chatThread, fleetRepo, threadWorktree, txManager };
  }

  it('AC-12: a thread whose repo row was deleted answers repoId null, with no profiles and a zero cap', async () => {
    const { repository, fleetRepo } = build(
      { projectId: 'P', repoId: 'gone', worktrees: [{ repoId: 'gone', prRequestedById: 'U', prRequestedByType: 'USER' }] }, null,
    );
    await expect(repository.prContext('T')).resolves.toEqual({
      projectId: 'P', repoId: null, autoReviewProfiles: [], autoReviewMaxCostUsd: '0.0000',
      requestedBy: { id: 'U', type: 'USER' },
    });
    expect(fleetRepo.findUnique).toHaveBeenCalledWith({ where: { id: 'gone' }, select: { autoReviewProfiles: true, autoReviewMaxCostUsd: true } });
  });

  it('reads the repo auto-review settings and the PR requester for a dispatch', async () => {
    const { repository } = build(
      { projectId: 'P', repoId: 'R', prRequestedById: 'U', prRequestedByType: 'USER', worktrees: [{ repoId: 'R', prRequestedById: 'A', prRequestedByType: 'AGENT' }] },
      { autoReviewProfiles: ['fast'], autoReviewMaxCostUsd: new Prisma.Decimal('2.5') },
    );
    await expect(repository.prContext('T')).resolves.toEqual({
      projectId: 'P', repoId: 'R', autoReviewProfiles: ['fast'], autoReviewMaxCostUsd: '2.5000',
      requestedBy: { id: 'A', type: 'AGENT' },
    });
  });

  it('answers null for a thread that no longer exists', async () => {
    const { repository, fleetRepo } = build(null);
    await expect(repository.prContext('T')).resolves.toBeNull();
    expect(fleetRepo.findUnique).not.toHaveBeenCalled();
  });

  it('US-016: records a dispatched job id on the addressed worktree and clears the previous error', async () => {
    const { repository, chatThread, threadWorktree } = build({ projectId: 'P', repoId: 'R' });
    await repository.recordPrReview('T', { jobId: 'J1' });
    expect(threadWorktree.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { threadId: 'T', repoId: 'R' }, data: { prReviewJobId: 'J1', prReviewError: null },
    });
    expect(chatThread.updateMany).not.toHaveBeenCalled();
  });

  it('US-016: records a skip reason without touching the job link, and never the thread row', async () => {
    const { repository, chatThread, threadWorktree } = build({ projectId: 'P', repoId: 'R' });
    await repository.recordPrReview('T', { error: 'dispatch_refused' });
    expect(threadWorktree.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { threadId: 'T', repoId: 'R' }, data: { prReviewError: 'dispatch_refused' },
    });
    expect(chatThread.updateMany).not.toHaveBeenCalled();
  });

  it('US-016: a rejected worktree write rejects the review record', async () => {
    const { repository, threadWorktree } = build({ projectId: 'P', repoId: 'R' });
    threadWorktree.updateMany.mockRejectedValue(new Error('worktree write failed'));

    await expect(repository.recordPrReview('T', { jobId: 'J1' })).rejects.toThrow('worktree write failed');
  });
});

/**
 * thread-grow-in-place US-002 — the worktree reads and writes at the repository level, without a database: every read
 * that reaches `mapThread` also loads the worktrees, `mapThread` maps them (and maps none for a row read without the
 * include), a REPO create locks its repository and refuses a feature another active thread's worktree holds, and the
 * four worktree methods answer the rows and queries the later stories build on.
 */
describe('PrismaChatThreadRepository worktrees (thread-grow-in-place US-002)', () => {
  const worktreeRow = (over: Record<string, unknown> = {}) => ({
    id: 'tw1', threadId: 'T', repoId: 'R', feature: 'f', baseRef: 'trunk', specPath: '.nax/features/f/spec.md',
    writtenPaths: ['a.md'], publishedSha: 's1', specPublished: true, lastWrite: null, stale: false,
    prUrl: null, prNumber: null, prError: null, prRequestedById: null, prRequestedByType: null,
    prReviewJobId: null, prReviewError: null, latestSpecVersion: null, latestSpecSha256: null, latestSpecUiImpact: null, publishedSpecSha256: null,
    prState: null, removedAt: null, removedReason: null,
    publishedMockSetSha256: null, mockSkipReason: null, mockSkipSetSha256: null,
    createdAt: new Date(0), updatedAt: new Date(0),
    repo: { owner: 'acme', name: 'app' }, ...over,
  });

  const threadRow = (over: Record<string, unknown> = {}) => ({
    id: 'T', projectId: 'P', kind: 'REPO', repoId: 'R', baseRef: 'trunk', feature: 'f', title: 'x', createdById: 'U', runnerId: null,
    backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: { toString: () => '5' },
    costUsd: { toString: () => '0' }, tokens: null, specPath: '.nax/features/f/spec.md', pendingQuestion: null, session: null,
    writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null,
    lastActivityAt: new Date(0), createdAt: new Date(0), ...over,
  });

  const repositoryOf = (client: Record<string, unknown>) =>
    new PrismaChatThreadRepository({ client } as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, mockAuditRecorder, new ThreadEventBus(), mockPermissionService);

  it('get() maps the thread\'s worktrees, naming the repository owner/name, and loads them in the same query', async () => {
    const findFirst = vi.fn(async () => threadRow({ worktrees: [worktreeRow()] }));
    const repo = repositoryOf({
      chatThread: { findFirst }, fleetJob: { findFirst: vi.fn(async () => null) }, $queryRaw: vi.fn(async () => []),
    });

    const thread = await repo.get({ kind: 'project', projectId: 'P' }, 'T');

    expect(thread?.worktrees).toEqual([expect.objectContaining({
      id: 'tw1', threadId: 'T', repoId: 'R', repo: 'acme/app', feature: 'f', baseRef: 'trunk',
      specPath: '.nax/features/f/spec.md', writtenPaths: ['a.md'], publishedSha: 's1', specPublished: true, stale: false,
    })]);
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 'T', projectId: 'P', kind: { not: 'WORKSPACE' } }, include: threadInclude,
    });
  });

  it('get() maps a row read without the include to no worktrees', async () => {
    const repo = repositoryOf({
      chatThread: { findFirst: vi.fn(async () => threadRow()) }, fleetJob: { findFirst: vi.fn(async () => null) },
    });

    expect((await repo.get({ kind: 'project', projectId: 'P' }, 'T'))?.worktrees).toEqual([]);
  });

  it('list() loads each thread\'s worktrees in its own query, oldest first', async () => {
    const findMany = vi.fn(async () => [threadRow({ worktrees: [worktreeRow()] })]);
    const repo = repositoryOf({
      chatThread: { findMany },
      fleetJob: { findMany: vi.fn(async () => []) },
      user: { findMany: vi.fn(async () => []) },
      agent: { findMany: vi.fn(async () => []) },
      $queryRaw: vi.fn(async () => []),
    });

    const threads = await repo.list({ kind: 'project', projectId: 'P' }, undefined, 0, 20);

    expect(threads[0]?.worktrees).toHaveLength(1);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ include: threadInclude }));
  });

  it('mock-publish: list() reads the mock sets of a page in one query and marks each worktree', async () => {
    const approved = [{ threadId: 'T', id: 'M', slug: 'inbox', version: 1, sha256: 'a'.repeat(64), bytes: 10, targetRepoIds: [] as string[] }];
    const queryRaw = vi.fn(async () => approved);
    const repo = repositoryOf({
      chatThread: { findMany: vi.fn(async () => [
        threadRow({ worktrees: [worktreeRow(), worktreeRow({ id: 'tw2', repoId: 'R2' })] }),
        threadRow({ id: 'T2', worktrees: [worktreeRow({ id: 'tw3', threadId: 'T2' })] }),
      ]) },
      fleetJob: { findMany: vi.fn(async () => []) },
      user: { findMany: vi.fn(async () => []) },
      agent: { findMany: vi.fn(async () => []) },
      $queryRaw: queryRaw,
    });

    const threads = await repo.list({ kind: 'project', projectId: 'P' }, undefined, 0, 20);

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(threads.map((thread) => thread.worktrees.map((row) => row.mocksAhead))).toEqual([[true, true], [false]]);
  });

  it('a removed worktree whose spec changed UI keeps an undeclared mock away from the live ones', async () => {
    const mock = { threadId: 'T', version: 1, sha256: 'a'.repeat(64), bytes: 10, targetRepoIds: [] as string[] };
    const repo = repositoryOf({
      chatThread: { findMany: vi.fn(async () => [threadRow({ kind: 'PROJECT', worktrees: [
        worktreeRow({ latestSpecUiImpact: 'changes', removedAt: new Date(0), removedReason: 'pr_done' }),
        worktreeRow({ id: 'tw2', repoId: 'R2', latestSpecUiImpact: 'none' }),
      ] })]) },
      fleetJob: { findMany: vi.fn(async () => []) },
      user: { findMany: vi.fn(async () => []) },
      agent: { findMany: vi.fn(async () => []) },
      $queryRaw: vi.fn(async () => [{ ...mock, id: 'M1', slug: 'inbox' }]),
    });

    const threads = await repo.list({ kind: 'project', projectId: 'P' }, undefined, 0, 20);

    // Before: the mock fell to R2 once R was removed, so R2 read as having a mock to publish.
    expect(threads[0]?.worktrees.map((row) => row.mocksAhead)).toEqual([false, false]);
  });

  it('mock-flow-checks: list() marks each worktree against its own set, still from one query', async () => {
    const mock = { threadId: 'T', version: 1, sha256: 'a'.repeat(64), bytes: 10, targetRepoIds: [] as string[] };
    const queryRaw = vi.fn(async () => [
      { ...mock, id: 'M1', slug: 'aimed', targetRepoIds: ['R2'] },
      { ...mock, id: 'M2', slug: 'undeclared' },
    ]);
    const repo = repositoryOf({
      chatThread: { findMany: vi.fn(async () => [threadRow({ worktrees: [
        worktreeRow({ publishedMockSetSha256: mockSetOf([{ ...mock, id: 'M2', slug: 'undeclared' }]).sha256, latestSpecUiImpact: 'changes' }),
        worktreeRow({ id: 'tw2', repoId: 'R2', publishedMockSetSha256: mockSetOf([{ ...mock, id: 'M1', slug: 'aimed' }]).sha256 }),
      ] })]) },
      fleetJob: { findMany: vi.fn(async () => []) },
      user: { findMany: vi.fn(async () => []) },
      agent: { findMany: vi.fn(async () => []) },
      $queryRaw: queryRaw,
    });

    const threads = await repo.list({ kind: 'project', projectId: 'P' }, undefined, 0, 20);

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(threads[0]?.worktrees.map((row) => row.mocksAhead)).toEqual([false, false]);
    // #765: the list never looks up which mocks a spec names.
    expect(threads[0]?.worktrees.map((row) => row.mockRefsUnnamed)).toEqual([[], []]);
  });

  it('mock-flow-checks: get() looks up the published draft only when a newer one exists, once', async () => {
    const published = 'a'.repeat(64);
    const rowOf = (over: Record<string, unknown>) => worktreeRow({
      publishedSpecSha256: published, latestSpecSha256: published, latestSpecUiImpact: 'changes', ...over,
    });
    const specVersions = vi.fn(async () => [{ worktreeId: 'tw2', uiImpact: 'none' }]);
    const worktrees: unknown[] = [rowOf({})];
    const repo = repositoryOf({
      chatThread: { findFirst: vi.fn(async () => threadRow({ worktrees })) },
      fleetJob: { findFirst: vi.fn(async () => null) },
      threadSpecVersion: { findMany: specVersions },
      $queryRaw: vi.fn(async () => []),
    });

    await repo.get({ kind: 'project', projectId: 'P' }, 'T');
    expect(specVersions).not.toHaveBeenCalled();

    worktrees.push(rowOf({ id: 'tw2', repoId: 'R2', latestSpecSha256: 'b'.repeat(64) }));
    const thread = await repo.get({ kind: 'project', projectId: 'P' }, 'T');

    expect(specVersions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { OR: [{ worktreeId: 'tw2', sha256: published }] },
    }));
    expect(thread?.worktrees.map((row) => row.uiMockGap)).toEqual(['changes', null]);
  });

  describe('#765: get() asked for mock references says which committed mocks the published spec does not name', () => {
    const mock = { threadId: 'T', version: 1, sha256: 'a'.repeat(64), bytes: 10, targetRepoIds: [] as string[] };
    const approved = ['inbox', 'inbox-empty'].map((slug) => ({ ...mock, id: slug, slug }));
    const committed = mockSetOf(approved).sha256;
    /** `$queryRaw` answers the approved mocks, or the published spec text for the one query that joins the drafts. */
    const rawOf = (spec: string | null) => vi.fn(async (strings: TemplateStringsArray) =>
      strings.join('').includes('ThreadSpecVersion') ? (spec === null ? [] : [{ content: spec }]) : approved);
    const repoOf = (worktree: Record<string, unknown>, queryRaw: ReturnType<typeof rawOf>) => repositoryOf({
      chatThread: { findFirst: vi.fn(async () => threadRow({ worktrees: [worktreeRow(worktree)] })) },
      fleetJob: { findFirst: vi.fn(async () => null) },
      threadWorktree: { findMany: vi.fn(async () => [{ repoId: 'R', latestSpecUiImpact: 'changes', publishedMockSetSha256: worktree.publishedMockSetSha256 ?? null, removedAt: null }]) },
      threadSpecVersion: { findMany: vi.fn(async () => []) },
      $queryRaw: queryRaw,
    });

    it.each([
      ['names neither', '# SPEC\n\nBuild the inbox.', ['.nax/features/f/mocks/inbox-empty.html', '.nax/features/f/mocks/inbox.html']],
      ['names one', 'Follow `.nax/features/f/mocks/inbox.html`.', ['.nax/features/f/mocks/inbox-empty.html']],
      ['names both', 'Follow .nax/features/f/mocks/inbox.html and .nax/features/f/mocks/inbox-empty.html.', []],
    ])('a published spec that %s', async (_name, spec, expected) => {
      const repo = repoOf({ publishedMockSetSha256: committed }, rawOf(spec));

      const thread = await repo.get({ kind: 'project', projectId: 'P' }, 'T', { mockRefs: true });

      expect(thread?.worktrees[0]?.mockRefsUnnamed).toEqual(expected);
    });

    it('says nothing when the published spec text is not stored', async () => {
      const repo = repoOf({ publishedMockSetSha256: committed }, rawOf(null));

      expect((await repo.get({ kind: 'project', projectId: 'P' }, 'T', { mockRefs: true }))?.worktrees[0]?.mockRefsUnnamed).toEqual([]);
    });

    it('says nothing, and reads no spec, when the mock set changed since the publish', async () => {
      const queryRaw = rawOf('# SPEC');
      const repo = repoOf({ publishedMockSetSha256: mockSetOf([approved[0]]).sha256 }, queryRaw);

      const thread = await repo.get({ kind: 'project', projectId: 'P' }, 'T', { mockRefs: true });

      expect(thread?.worktrees[0]?.mockRefsUnnamed).toEqual([]);
      expect(queryRaw.mock.calls.some(([strings]) => strings.join('').includes('ThreadSpecVersion'))).toBe(false);
    });

    it('a get() that does not ask looks nothing up and answers none', async () => {
      const queryRaw = rawOf('# SPEC');
      const repo = repoOf({ publishedMockSetSha256: committed }, queryRaw);

      const thread = await repo.get({ kind: 'project', projectId: 'P' }, 'T');

      expect(thread?.worktrees[0]?.mockRefsUnnamed).toEqual([]);
      expect(queryRaw.mock.calls.some(([strings]) => strings.join('').includes('ThreadSpecVersion'))).toBe(false);
    });

    it('pairs each worktree with its own feature, mock set and published spec', async () => {
      const aimed = [{ ...mock, id: 'inbox', slug: 'inbox', targetRepoIds: ['R'] }, { ...mock, id: 'cart', slug: 'cart', targetRepoIds: ['R2'] }];
      const setOf = (slug: string) => mockSetOf(aimed.filter((each) => each.slug === slug)).sha256;
      const specs: Record<string, string> = { R: '# SPEC\n\nNo mock named.', R2: 'Follow .nax/features/g/mocks/cart.html.' };
      const queryRaw = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) =>
        strings.join('').includes('ThreadSpecVersion') ? [{ content: specs[String(values[1])] }] : aimed);
      const live = [
        { repoId: 'R', latestSpecUiImpact: 'changes', publishedMockSetSha256: setOf('inbox'), removedAt: null },
        { repoId: 'R2', latestSpecUiImpact: 'changes', publishedMockSetSha256: setOf('cart'), removedAt: null },
      ];
      const repo = repositoryOf({
        chatThread: { findFirst: vi.fn(async () => threadRow({ kind: 'PROJECT', worktrees: [
          worktreeRow({ latestSpecUiImpact: 'changes', publishedMockSetSha256: setOf('inbox') }),
          worktreeRow({ id: 'tw2', repoId: 'R2', feature: 'g', latestSpecUiImpact: 'changes', publishedMockSetSha256: setOf('cart') }),
        ] })) },
        fleetJob: { findFirst: vi.fn(async () => null) },
        threadWorktree: { findMany: vi.fn(async () => live) },
        threadSpecVersion: { findMany: vi.fn(async () => []) },
        $queryRaw: queryRaw,
      });

      const thread = await repo.get({ kind: 'project', projectId: 'P' }, 'T', { mockRefs: true });

      expect(thread?.worktrees.map((row) => row.mockRefsUnnamed)).toEqual([['.nax/features/f/mocks/inbox.html'], []]);
    });

    it.each([
      ['no mock is committed', { publishedMockSetSha256: null }],
      ['the spec is not published', { publishedMockSetSha256: committed, specPublished: false }],
      ['the worktree is removed', { publishedMockSetSha256: committed, removedAt: new Date(0), removedReason: 'idle' }],
    ])('asks nothing more when %s', async (_name, worktree) => {
      const queryRaw = rawOf('# SPEC');
      const repo = repoOf(worktree, queryRaw);

      const thread = await repo.get({ kind: 'project', projectId: 'P' }, 'T', { mockRefs: true });

      expect(thread?.worktrees[0]?.mockRefsUnnamed).toEqual([]);
      expect(queryRaw.mock.calls.some(([strings]) => strings.join('').includes('ThreadSpecVersion'))).toBe(false);
    });
  });

  it('committedMockSlugs reads the removed worktrees too: a removed one that said the UI changes keeps the mock from a live one', async () => {
    const mock = { threadId: 'T', version: 1, sha256: 'a'.repeat(64), bytes: 10, targetRepoIds: [] as string[] };
    const published = mockSetOf([{ ...mock, id: 'inbox', slug: 'inbox' }]).sha256;
    const findMany = vi.fn(async () => [
      { repoId: 'R', latestSpecUiImpact: 'none', publishedMockSetSha256: published, removedAt: null },
      { repoId: 'R2', latestSpecUiImpact: 'changes', publishedMockSetSha256: null, removedAt: new Date(0) },
    ]);
    const repo = repositoryOf({
      threadWorktree: { findMany },
      $queryRaw: vi.fn(async () => [{ ...mock, id: 'inbox', slug: 'inbox' }]),
    });

    // R had the mock published through the old fallback; its set is now empty, so the committed names are not known.
    expect(await repo.committedMockSlugs('T', 'R')).toEqual([]);
    expect(await repo.committedMockSlugs('T', 'R2')).toEqual([]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { threadId: 'T' } }));
  });

  it.each([
    ['the committed set is still the current one', ['inbox-empty', 'inbox'], ['inbox', 'inbox-empty']],
    ['the set changed since the publish', ['inbox'], []],
  ])('mock-flow-checks: committedMockSlugs when %s', async (_name, publishedSlugs, expected) => {
    const mock = { threadId: 'T', version: 1, sha256: 'a'.repeat(64), bytes: 10, targetRepoIds: [] as string[] };
    const approved = ['inbox', 'inbox-empty'].map((slug) => ({ ...mock, id: slug, slug }));
    const repo = repositoryOf({
      threadWorktree: { findMany: vi.fn(async () => [{
        repoId: 'R', latestSpecUiImpact: null, removedAt: null,
        publishedMockSetSha256: mockSetOf(approved.filter((each) => publishedSlugs.includes(each.slug))).sha256,
      }]) },
      $queryRaw: vi.fn(async () => approved),
    });

    await expect(repo.committedMockSlugs('T', 'R')).resolves.toEqual(expected);
  });

  it('lockRepo takes the repository row lock, so two feature claims serialize', async () => {
    const queryRaw = vi.fn(async () => []);
    const repo = repositoryOf({ $queryRaw: queryRaw });

    await repo.lockRepo('R');

    const statement = (queryRaw.mock.calls.at(0) ?? []).join('?');
    expect(statement).toContain('FOR UPDATE');
    expect(queryRaw).toHaveBeenCalledWith(expect.anything(), 'R');
  });

  it('findActiveWorktreeHolder answers an ACTIVE holder, ignoring the thread named as the opener', async () => {
    const findFirst = vi.fn(async () => ({ threadId: 'other' }));
    const repo = repositoryOf({ threadWorktree: { findFirst } });

    await expect(repo.findActiveWorktreeHolder('R', 'f', 'T')).resolves.toBe('other');
    expect(findFirst).toHaveBeenCalledWith({
      // worktree-cleanup US-004: a removed row holds nothing, so it never answers as a holder.
      where: { repoId: 'R', feature: 'f', thread: { status: 'ACTIVE' }, threadId: { not: 'T' }, removedAt: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { threadId: true },
    });
  });

  it('findActiveWorktreeHolder checks every thread when the opener has no id yet', async () => {
    const findFirst = vi.fn(async () => null);
    const repo = repositoryOf({ threadWorktree: { findFirst } });

    await expect(repo.findActiveWorktreeHolder('R', 'f', null)).resolves.toBeNull();
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { repoId: 'R', feature: 'f', thread: { status: 'ACTIVE' }, removedAt: null },
    }));
  });

  it('US-004: findActiveWorktreeHolder answers null for the only holder once its row is removed', async () => {
    const findFirst = vi.fn(async (args: { where: { removedAt?: unknown } }) => (args.where.removedAt === null ? null : { threadId: 'T' }));
    const repo = repositoryOf({ threadWorktree: { findFirst } });

    await expect(repo.findActiveWorktreeHolder('R', 'f', null)).resolves.toBeNull();
  });

  it('US-004: deleteWorktree deletes only the removed row it names, so a live row is never deleted', async () => {
    const deleteMany = vi.fn(async () => ({ count: 1 }));
    const kept = { latestSpecUiImpact: 'changes', publishedMockSetSha256: 'abc' };
    const findFirst = vi.fn(async () => kept);
    const repo = repositoryOf({ threadWorktree: { deleteMany, findFirst } });

    await expect(repo.deleteWorktree('tw1')).resolves.toEqual(kept);

    const where = { id: 'tw1', removedAt: { not: null } };
    expect(findFirst).toHaveBeenCalledWith({ where, select: { latestSpecUiImpact: true, publishedMockSetSha256: true } });
    expect(deleteMany).toHaveBeenCalledWith({ where });
  });

  it('listWorktrees reads the thread\'s rows with the shared worktree include', async () => {
    const findMany = vi.fn(async () => [worktreeRow()]);
    const repo = repositoryOf({ threadWorktree: { findMany } });

    const [worktree] = await repo.listWorktrees('T');

    expect(findMany).toHaveBeenCalledWith({ where: { threadId: 'T' }, ...worktreesInclude.worktrees });
    expect(worktree).toMatchObject({ id: 'tw1', repo: 'acme/app', feature: 'f' });
  });

  it('US-004: listWorktrees keeps returning removed rows, mapping removedAt to an ISO string and the reason', async () => {
    const findMany = vi.fn(async () => [worktreeRow({
      removedAt: new Date('2026-10-17T03:04:05.000Z'), removedReason: 'idle', prState: 'merged',
    })]);
    const repo = repositoryOf({ threadWorktree: { findMany } });

    const [worktree] = await repo.listWorktrees('T');

    // No removedAt filter on the history read: a removed row stays listed.
    expect(findMany).toHaveBeenCalledWith({ where: { threadId: 'T' }, ...worktreesInclude.worktrees });
    expect(worktree).toMatchObject({
      repo: 'acme/app', removedAt: '2026-10-17T03:04:05.000Z', removedReason: 'idle', prState: 'merged', unpublished: false,
    });
  });

  it('threadGate answers the thread\'s kind and status for the open-worktree route', async () => {
    const findUnique = vi.fn(async () => ({ kind: 'PROJECT', status: 'ACTIVE' }));
    const repo = repositoryOf({ chatThread: { findUnique } });

    await expect(repo.threadGate('T')).resolves.toEqual({ kind: 'PROJECT', status: 'ACTIVE' });
    expect(findUnique).toHaveBeenCalledWith({ where: { id: 'T' }, select: { kind: true, status: true } });
  });

  it('threadGate reads an unknown kind as REPO and answers null for a missing thread', async () => {
    const legacy = repositoryOf({ chatThread: { findUnique: vi.fn(async () => ({ kind: 'LEGACY', status: 'ACTIVE' })) } });
    const missing = repositoryOf({ chatThread: { findUnique: vi.fn(async () => null) } });

    await expect(legacy.threadGate('T')).resolves.toEqual({ kind: 'REPO', status: 'ACTIVE' });
    await expect(missing.threadGate('T')).resolves.toBeNull();
  });

  it('B1: threadGate with lock takes the thread row FOR UPDATE before it reads the gate', async () => {
    const queryRaw = vi.fn(async () => []);
    const findUnique = vi.fn(async () => ({ kind: 'PROJECT', status: 'ARCHIVED' }));
    const repo = repositoryOf({ chatThread: { findUnique }, $queryRaw: queryRaw });

    await expect(repo.threadGate('T', { lock: true })).resolves.toEqual({ kind: 'PROJECT', status: 'ARCHIVED' });
    const statement = (queryRaw.mock.calls.at(0) ?? []).join('?');
    expect(statement).toContain('ChatThread');
    expect(statement).toContain('FOR UPDATE');
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(findUnique.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER);
    // Without the option the gate stays a plain read: the list and detail readers never lock the row.
    await repo.threadGate('T');
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('M1: handoffs reads every addressed worktree\'s newest PLAN and RUN in one DISTINCT ON query', async () => {
    const queryRaw = vi.fn(async (..._args: unknown[]) => [
      { id: 'p2', repoId: 'R1', command: 'PLAN', state: 'COMPLETED', stateReason: null },
      { id: 'r1', repoId: 'R1', command: 'RUN', state: 'RUNNING', stateReason: null },
      { id: 'p3', repoId: 'R2', command: 'PLAN', state: 'FAILED', stateReason: 'nax_failed' },
    ]);
    const repo = repositoryOf({ $queryRaw: queryRaw });

    const handoffs = await repo.handoffs('T', ['R1', 'R2', 'R3']);

    const strings = (queryRaw.mock.calls.at(0) ?? [])[0] as unknown as string[];
    expect(strings.join(' ')).toContain('DISTINCT ON ("repoId", "command")');
    expect(strings.join(' ')).toContain('ORDER BY "repoId", "command", "queuedAt" DESC, "id" DESC');
    expect(handoffs.get('R1')).toEqual({
      plan: { jobId: 'p2', state: 'COMPLETED', stateReason: null },
      run: { jobId: 'r1', state: 'RUNNING', stateReason: null },
    });
    expect(handoffs.get('R2')).toEqual({ plan: { jobId: 'p3', state: 'FAILED', stateReason: 'nax_failed' }, run: null });
    // A repository with no job answers both sides null, and a thread with no worktree asks nothing at all.
    expect(handoffs.get('R3')).toEqual({ plan: null, run: null });
    await repo.handoffs('T', []);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('M1: handoffs carries the thread and the repository list into the query params', async () => {
    const queryRaw = vi.fn(async () => []);
    const repo = repositoryOf({ $queryRaw: queryRaw });

    await repo.handoffs('T', ['R1', 'R2']);

    const values = (queryRaw.mock.calls.at(0) ?? []).slice(1);
    expect(values).toContain('T');
    expect(values.length).toBe(2);
  });

  it('insertWorktree writes the row and answers it with its repository', async () => {
    const create = vi.fn(async () => worktreeRow({ id: 'tw2', feature: 'new-feature' }));
    const repo = repositoryOf({ threadWorktree: { create } });

    const worktree = await repo.insertWorktree({ threadId: 'T', repoId: 'R', feature: 'new-feature', baseRef: 'trunk', specPath: '.nax/features/new-feature/spec.md' });

    expect(create).toHaveBeenCalledWith({
      data: { threadId: 'T', repoId: 'R', feature: 'new-feature', baseRef: 'trunk', specPath: '.nax/features/new-feature/spec.md' },
      include: worktreesInclude.worktrees.include,
    });
    expect(worktree).toMatchObject({ id: 'tw2', repoId: 'R', repo: 'acme/app', feature: 'new-feature', stale: false });
  });

  it('create() refuses threads.featureTaken when another active thread\'s worktree holds the feature, and writes no thread', async () => {
    const create = vi.fn(async () => threadRow());
    const queryRaw = vi.fn(async () => []);
    const findFirst = vi.fn(async () => ({ threadId: 'other' }));
    const repo = repositoryOf({ chatThread: { create }, threadWorktree: { findFirst }, $queryRaw: queryRaw });

    await expect(repo.create({
      kind: 'REPO', projectId: 'P', repoId: 'R', baseRef: 'trunk', feature: 'f', title: 'x', createdById: 'U',
      backend: { kind: 'native' }, skills: [], maxCostUsd: '5', ticketId: null,
    })).rejects.toMatchObject({ code: 409, prefix: 'threads.featureTaken', args: { feature: 'f' } });
    expect(create).not.toHaveBeenCalled();
    // The repository lock is taken before the holder lookup, never after.
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(findFirst.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER);
  });

  it('create() of a REPO thread locks the repository and checks the holder before it inserts', async () => {
    const create = vi.fn(async () => threadRow({ worktrees: [worktreeRow()] }));
    const queryRaw = vi.fn(async () => []);
    const findFirst = vi.fn(async () => null);
    const repo = repositoryOf({ chatThread: { create }, threadWorktree: { findFirst }, $queryRaw: queryRaw });

    const thread = await repo.create({
      kind: 'REPO', projectId: 'P', repoId: 'R', baseRef: 'trunk', feature: 'f', title: 'x', createdById: 'U',
      backend: { kind: 'native' }, skills: [], maxCostUsd: '5', ticketId: null,
    });

    expect(queryRaw).toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { repoId: 'R', feature: 'f', thread: { status: 'ACTIVE' }, removedAt: null },
    }));
    expect(thread.worktrees).toEqual([expect.objectContaining({ id: 'tw1', repo: 'acme/app', feature: 'f' })]);
  });

  it('create() of a PROJECT thread neither locks a repository nor nests a worktree', async () => {
    const create = vi.fn(async () => threadRow({ kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null }));
    const queryRaw = vi.fn(async () => []);
    const findFirst = vi.fn(async () => null);
    const repo = repositoryOf({ chatThread: { create }, threadWorktree: { findFirst }, $queryRaw: queryRaw });

    const thread = await repo.create({
      kind: 'PROJECT', projectId: 'P', repoId: null, baseRef: null, feature: null, title: 'x', createdById: 'U',
      backend: { kind: 'native' }, skills: [], maxCostUsd: '5', ticketId: null,
    });

    expect(queryRaw).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
    expect(thread.worktrees).toEqual([]);
  });

  // ── branch fix B1/B3/B4: the worktree PR reader and the rotating done list ─────────────────────────────
  it('B3: findRefreshableWorktreePrs orders by the last refresh attempt, never-attempted ahead of the rest', async () => {
    const findMany = vi.fn(async () => []);
    const repo = repositoryOf({ threadWorktree: { findMany } });

    await repo.findRefreshableWorktreePrs(500);

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      orderBy: [{ prRefreshedAt: { sort: 'asc', nulls: 'first' } }, { updatedAt: 'asc' }, { id: 'asc' }],
      take: 500,
    }));
  });

  it('B1: setWorktreePrState writes only while the row still names the PR that was read and is not removed', async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const repo = repositoryOf({ threadWorktree: { updateMany } });

    await expect(repo.setWorktreePrState('w1', 7, 'merged', 'abc')).resolves.toBe(true);

    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'w1', prNumber: 7, removedAt: null },
      data: { prState: 'merged', prHeadSha: 'abc', prRefreshedAt: expect.any(Date) },
    });
  });

  it('B1: setWorktreePrState answers false when a concurrent publish moved the row to another PR', async () => {
    const updateMany = vi.fn(async () => ({ count: 0 }));
    const repo = repositoryOf({ threadWorktree: { updateMany } });

    await expect(repo.setWorktreePrState('w1', 7, 'merged', 'abc')).resolves.toBe(false);
  });

  it('B3: touchWorktreePrRefresh records the attempt alone, and writes nothing for no ids', async () => {
    const updateMany = vi.fn(async () => ({ count: 2 }));
    const repo = repositoryOf({ threadWorktree: { updateMany } });

    await repo.touchWorktreePrRefresh(['w1', 'w2']);
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: { in: ['w1', 'w2'] }, removedAt: null }, data: { prRefreshedAt: expect.any(Date) },
    });

    await repo.touchWorktreePrRefresh([]);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });

  it('B4: doneWorktreesFor lists least recently offered first and stamps a full page', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      id: `w${i}`, threadId: `t${i}`, repoId: 'R', feature: `f${i}`, prHeadSha: null,
    }));
    const queryRaw = vi.fn(async (..._args: unknown[]) => rows);
    const updateMany = vi.fn(async () => ({ count: 100 }));
    const repo = repositoryOf({ $queryRaw: queryRaw, threadWorktree: { updateMany } });

    const done = await repo.doneWorktreesFor('run-1');

    const strings = (queryRaw.mock.calls.at(0) ?? [])[0] as unknown as string[];
    expect(strings.join(' ')).toContain('ORDER BY w."doneOfferedAt" ASC NULLS FIRST');
    expect(done).toHaveLength(100);
    expect(done[0]).toEqual({ threadId: 't0', repoId: 'R', feature: 'f0' });
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: { in: rows.map((row) => row.id) } }, data: { doneOfferedAt: expect.any(Date) },
    });
  });

  it('B4: doneWorktreesFor writes nothing for a page that is not full — every eligible row was listed', async () => {
    const queryRaw = vi.fn(async () => [{ id: 'w0', threadId: 't0', repoId: 'R', feature: 'f0', prHeadSha: 'abc' }]);
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const repo = repositoryOf({ $queryRaw: queryRaw, threadWorktree: { updateMany } });

    await expect(repo.doneWorktreesFor('run-1')).resolves.toEqual([
      { threadId: 't0', repoId: 'R', feature: 'f0', headSha: 'abc' },
    ]);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each(['abc', undefined])('D-2: revalidation scopes the exact identity and all eligibility rules without rotating (%s)', async (headSha) => {
    const queryRaw = vi.fn(async () => []);
    const updateMany = vi.fn();
    const repo = repositoryOf({ $queryRaw: queryRaw, threadWorktree: { updateMany } });
    await expect(repo.doneWorktreesFor('ours', {
      threadId: 'T', repoId: 'R', feature: 'f', ...(headSha ? { headSha } : {}),
    })).resolves.toEqual([]);
    const args = queryRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
    const statement = Prisma.sql(...args);
    expect(statement.sql).toContain('w."removedAt" IS NULL');
    expect(statement.sql).toContain('w."prState" IN');
    expect(statement.sql).toContain('t."kind" = \'PROJECT\'');
    expect(statement.sql).toContain('t."status" = \'ACTIVE\'');
    expect(statement.sql).toContain('t."runnerId" = ?');
    expect(statement.sql).toContain('NOT EXISTS');
    expect(statement.sql).toContain('f."threadId" = w."threadId"');
    expect(statement.sql).toContain('f."repoId" = w."repoId"');
    expect(statement.sql).toContain('f."state" IN');
    expect(statement.sql).toContain('w."threadId" = ? AND w."repoId" = ?');
    expect(statement.sql).toContain('w."feature" = ? AND w."prHeadSha" IS NOT DISTINCT FROM ?');
    expect(statement.values).toEqual(expect.arrayContaining(['ours', 'T', 'R', 'f', headSha ?? null]));
    expect(statement.values.at(-1)).toBe(1);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('B4: a rotation stamp that fails only warns, and the page is still answered', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      id: `w${i}`, threadId: `t${i}`, repoId: 'R', feature: `f${i}`, prHeadSha: null,
    }));
    const queryRaw = vi.fn(async () => rows);
    const updateMany = vi.fn(async () => { throw new Error('stamp failed'); });
    const repo = repositoryOf({ $queryRaw: queryRaw, threadWorktree: { updateMany } });

    await expect(repo.doneWorktreesFor('run-1')).resolves.toHaveLength(100);
  });
});

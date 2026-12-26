import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '../../generated/prisma/client';
import { FleetCommandType } from '../../common/enums';
import type { FleetCommandRecord, FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import { ThreadJobEffects } from './thread-job-effects';
import { THREAD_WAITING_CHECK } from './thread-waiting-check.event';

function fakePrisma(opts: { threadPendingQuestion?: unknown; threadId?: string } = {}) {
  const thread = { id: opts.threadId ?? 'T', pendingQuestion: (opts.threadPendingQuestion ?? { requestId: 'q1', text: 'Which repo?', expiresAt: 'E' }) as unknown };
  const fleetJob = { findUnique: vi.fn(async () => ({ id: 'J', threadId: thread.id })) };
  const chatThread = {
    findUnique: vi.fn(async () => thread),
    update: vi.fn(async ({ data }: { data: { pendingQuestion: unknown } }) => Object.assign(thread, data)),
  };
  const fleetCommand = { update: vi.fn(async () => ({})) };
  const chatMessage = { updateMany: vi.fn(async () => ({ count: 0 })) };
  const client = { fleetJob, chatThread, fleetCommand, chatMessage };
  return { prisma: { client } as never, thread, client, chatThread, fleetCommand, fleetJob };
}

const answerCommand = (over: Partial<FleetCommandRecord> = {}): FleetCommandRecord => ({
  id: 'cmd1', runnerId: 'R', jobId: 'J', type: FleetCommandType.THREAD_ANSWER, leaseEpoch: 1,
  payload: { requestId: 'q1', text: 'acme/app' }, createdAt: new Date(0), deliveredAt: null, ackedAt: null, ackResult: null,
  ...over,
});

describe('ThreadJobEffects.onInputAck (US-004)', () => {
  it('US-004 AC10: an ok ack for a THREAD_ANSWER clears the thread pendingQuestion when the requestId matches', async () => {
    const { prisma, thread } = fakePrisma();
    await new ThreadJobEffects(prisma).onInputAck(answerCommand(), 'ok', '');
    expect(thread.pendingQuestion).toBe(Prisma.DbNull);
  });

  it('US-004 AC11: a rejected ack for a THREAD_ANSWER keeps the thread pendingQuestion', async () => {
    const { prisma, thread } = fakePrisma();
    await new ThreadJobEffects(prisma).onInputAck(answerCommand(), 'rejected', 'not_pending');
    expect(thread.pendingQuestion).toMatchObject({ requestId: 'q1' });
  });

  it('US-004 AC10: an ok ack for a THREAD_ANSWER keeps a pendingQuestion with a different requestId', async () => {
    const { prisma, thread } = fakePrisma({ threadPendingQuestion: { requestId: 'q2', text: 'Next?', expiresAt: 'E' } });
    await new ThreadJobEffects(prisma).onInputAck(answerCommand(), 'ok', '');
    expect(thread.pendingQuestion).toMatchObject({ requestId: 'q2' });
  });

  it('US-004 AC10: an ok ack for a THREAD_ANSWER reads the command job and clears the pendingQuestion of its thread', async () => {
    const { prisma, chatThread, fleetJob } = fakePrisma({ threadId: 'T9' });
    await new ThreadJobEffects(prisma).onInputAck(answerCommand(), 'ok', '');
    expect(fleetJob.findUnique).toHaveBeenCalledWith({ where: { id: 'J' }, select: { id: true, threadId: true } });
    expect(chatThread.update).toHaveBeenCalledWith({ where: { id: 'T9' }, data: { pendingQuestion: Prisma.DbNull } });
  });

  it('US-004 AC10: the ack still rewrites the command payload to the requestId', async () => {
    const { prisma, fleetCommand } = fakePrisma();
    await new ThreadJobEffects(prisma).onInputAck(answerCommand(), 'ok', '');
    expect(fleetCommand.update).toHaveBeenCalledWith({ where: { id: 'cmd1' }, data: { payload: { requestId: 'q1' } } });
  });
});

/**
 * thread-agents-modes US-008 fix round 1 (F2): a decision shares the `THREAD_ANSWER` type with a text answer but not
 * its pending question. The two pending lists are written by independent ingest paths, so they can hold the same
 * request id; an accepted decision must not delete the unanswered question.
 */
describe('ThreadJobEffects.onInputAck for an approval decision (US-008 F2)', () => {
  const decisionCommand = (over: Partial<FleetCommandRecord> = {}): FleetCommandRecord =>
    answerCommand({ payload: { requestId: 'q1', decision: 'allow' }, ...over });

  it('F2: an ok ack for a decision keeps a pendingQuestion that shares its requestId', async () => {
    const { prisma, thread } = fakePrisma();

    await new ThreadJobEffects(prisma).onInputAck(decisionCommand(), 'ok', '');

    expect(thread.pendingQuestion).toMatchObject({ requestId: 'q1' });
  });

  it('F2: the decision ack still rewrites the command payload to the requestId', async () => {
    const { prisma, fleetCommand } = fakePrisma();

    await new ThreadJobEffects(prisma).onInputAck(decisionCommand(), 'ok', '');

    expect(fleetCommand.update).toHaveBeenCalledWith({ where: { id: 'cmd1' }, data: { payload: { requestId: 'q1' } } });
  });
});

/**
 * B3 (whole-branch review): the decision route answers 200 as soon as the command is queued, so only the runner's ack
 * says whether the session took the decision. The effects record that outcome on the pending request it decided, and
 * answer a thread live event so the open page refetches instead of displaying "queued" forever.
 */
const pendingApproval = { requestId: 'q1', tool: 'bash', summary: 'Run the migration', expiresAt: '2026-11-24T01:00:00.000Z' };

function decisionPrisma(opts: { pendingApprovals?: unknown } = {}) {
  const thread = { id: 'T', pendingApprovals: (opts.pendingApprovals ?? null) as unknown, pendingQuestion: null as unknown };
  const fleetJob = { findUnique: vi.fn(async () => ({ id: 'J', threadId: thread.id })) };
  const chatThread = {
    findUnique: vi.fn(async () => thread),
    update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => Object.assign(thread, data)),
  };
  const client = {
    fleetJob, chatThread,
    fleetCommand: { update: vi.fn(async () => ({})) },
    chatMessage: { updateMany: vi.fn(async () => ({ count: 0 })) },
  };
  return { prisma: { client } as never, thread, chatThread };
}

const decisionCommand = (payload: Record<string, unknown> = { requestId: 'q1', decision: 'allow' }): FleetCommandRecord =>
  answerCommand({ payload });

describe('ThreadJobEffects.onInputAck for a decision delivery (B3)', () => {
  it('B3: a rejected decision ack records the rejection on its pending request and returns a thread event', async () => {
    const { prisma, thread } = decisionPrisma({ pendingApprovals: [pendingApproval] });

    const events = await new ThreadJobEffects(prisma).onInputAck(decisionCommand(), 'rejected', 'expired');

    expect(thread.pendingApprovals).toEqual([
      { ...pendingApproval, delivery: { decision: 'allow', result: 'rejected', detail: 'expired', at: expect.any(String) } },
    ]);
    expect(events).toEqual([expect.objectContaining({ type: 'thread', threadId: 'T' })]);
  });

  it('B3: an ok decision ack records the ok delivery too, so a reopened page shows it was delivered', async () => {
    const { prisma, thread } = decisionPrisma({ pendingApprovals: [pendingApproval] });

    const events = await new ThreadJobEffects(prisma).onInputAck(decisionCommand({ requestId: 'q1', decision: 'deny' }), 'ok', '');

    expect(thread.pendingApprovals).toEqual([
      { ...pendingApproval, delivery: { decision: 'deny', result: 'ok', detail: null, at: expect.any(String) } },
    ]);
    expect(events).toEqual([expect.objectContaining({ type: 'thread', threadId: 'T' })]);
  });

  it('B3: a decision for a request the session already resolved writes nothing and returns no event', async () => {
    const { prisma, chatThread } = decisionPrisma({ pendingApprovals: [{ ...pendingApproval, requestId: 'other' }] });

    await expect(new ThreadJobEffects(prisma).onInputAck(decisionCommand(), 'rejected', 'expired')).resolves.toEqual([]);
    expect(chatThread.update).not.toHaveBeenCalled();
  });

  it('B3: a thread with no pending list writes nothing and returns no event', async () => {
    const { prisma, chatThread } = decisionPrisma();

    await expect(new ThreadJobEffects(prisma).onInputAck(decisionCommand(), 'rejected', 'expired')).resolves.toEqual([]);
    expect(chatThread.update).not.toHaveBeenCalled();
  });

  it('B3: bounds the stored detail to 200 characters', async () => {
    const { prisma, thread } = decisionPrisma({ pendingApprovals: [pendingApproval] });

    await new ThreadJobEffects(prisma).onInputAck(decisionCommand(), 'rejected', 'x'.repeat(300));

    expect((thread.pendingApprovals as Array<{ delivery: { detail: string } }>)[0]?.delivery.detail).toBe('x'.repeat(200));
  });

  it('B3 (control): a text answer ack records no delivery and returns no thread event', async () => {
    const { prisma, chatThread } = decisionPrisma({ pendingApprovals: [pendingApproval] });

    await expect(new ThreadJobEffects(prisma).onInputAck(answerCommand(), 'ok', '')).resolves.toEqual([]);
    expect(chatThread.update).not.toHaveBeenCalled();
  });
});

const publishCommand = (over: Partial<FleetCommandRecord> = {}): FleetCommandRecord => ({
  id: 'cmdP', runnerId: 'R', jobId: 'JP', type: FleetCommandType.THREAD_PUBLISH, leaseEpoch: 1,
  payload: {}, createdAt: new Date(0), deliveredAt: null, ackedAt: null, ackResult: null,
  ...over,
});

/** A fake whose thread row takes `lastWrite` writes; the job row resolves to the command's thread. */
function publishPrisma() {
  const chatThread = { update: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 1 })) };
  const threadWorktree = { findMany: vi.fn(async () => [{ id: 'W' }]), updateMany: vi.fn(async () => ({ count: 1 })) };
  const client = { $queryRaw: vi.fn(async () => []), chatThread, threadWorktree, fleetJob: { findUnique: vi.fn(async () => ({ id: 'JP', threadId: 'T' })) }, fleetCommand: { update: vi.fn(async () => ({})) }, chatMessage: {} };
  return { prisma: { client } as never, chatThread, threadWorktree };
}

describe('ThreadJobEffects.onInputAck for THREAD_PUBLISH (US-004)', () => {
  it('US-016: a rejected publish ack writes publish_failed with the ack detail to the worktree lastWrite, never the thread', async () => {
    const { prisma, chatThread, threadWorktree } = publishPrisma();
    await new ThreadJobEffects(prisma).onInputAck(publishCommand(), 'rejected', 'turn_running');
    expect(threadWorktree.updateMany).toHaveBeenCalledWith({
      where: { id: 'W' },
      data: { lastWrite: { kind: 'publish_failed', jobId: 'JP', at: expect.any(String), reason: 'turn_running' } },
    });
    expect(chatThread.updateMany).not.toHaveBeenCalled();
  });

  it('review A-L1: a rejected publish ack resolves its worktree among live rows only', async () => {
    const { prisma, threadWorktree } = publishPrisma();
    await new ThreadJobEffects(prisma).onInputAck(publishCommand(), 'rejected', 'turn_running');
    expect(threadWorktree.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { threadId: 'T', removedAt: null } }));
  });

  it('AC-8: the publish_failed lastWrite is stamped with the ack time', async () => {
    const { prisma, threadWorktree } = publishPrisma();
    const before = Date.now();
    await new ThreadJobEffects(prisma).onInputAck(publishCommand(), 'rejected', 'turn_running');
    const data = (threadWorktree.updateMany.mock.calls[0] as unknown as [{ data: { lastWrite: { at: string } } }])[0].data;
    const at = Date.parse(data.lastWrite.at);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });

  it('AC-8: a rejected publish ack with a detail longer than 64 characters keeps only 64', async () => {
    const { prisma, threadWorktree } = publishPrisma();
    await new ThreadJobEffects(prisma).onInputAck(publishCommand(), 'rejected', 'x'.repeat(100));
    const data = (threadWorktree.updateMany.mock.calls[0] as unknown as [{ data: { lastWrite: { reason: string } } }])[0].data;
    expect(data.lastWrite.reason).toBe('x'.repeat(64));
  });

  it('AC-8: a rejected publish ack with the publishing detail leaves lastWrite alone (its own result line follows)', async () => {
    const { prisma, chatThread, threadWorktree } = publishPrisma();
    await new ThreadJobEffects(prisma).onInputAck(publishCommand(), 'rejected', 'publishing');
    expect(chatThread.updateMany).not.toHaveBeenCalled();
    expect(threadWorktree.updateMany).not.toHaveBeenCalled();
  });

  it('AC-9: an ok publish ack writes nothing (the published line follows on the stream)', async () => {
    const { prisma, chatThread, threadWorktree } = publishPrisma();
    await new ThreadJobEffects(prisma).onInputAck(publishCommand(), 'ok', '');
    expect(chatThread.updateMany).not.toHaveBeenCalled();
    expect(threadWorktree.updateMany).not.toHaveBeenCalled();
  });

  it('AC-9: an ok publish ack does not rewrite the command payload either', async () => {
    const { prisma } = publishPrisma();
    const fleetCommand = (prisma as unknown as { client: { fleetCommand: { update: ReturnType<typeof vi.fn> } } }).client.fleetCommand;
    await new ThreadJobEffects(prisma).onInputAck(publishCommand(), 'ok', '');
    expect(fleetCommand.update).not.toHaveBeenCalled();
  });
});

/**
 * review-deferred-lows US-005: a rejected publish ack whose worktree lookup resolves to no single row is noted on
 * the thread transcript instead of being dropped, so the page says the runner refused it. The note's id is what the
 * ack answers so the caller publishes the live events.
 */
function publishNotePrisma(opts: { worktrees?: Array<{ id: string }>; noteId?: string } = {}) {
  const noteId = opts.noteId ?? 'note1';
  const chatMessage = {
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: noteId, ...data })),
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (where.id === noteId ? { threadId: 'T' } : null)),
  };
  const threadWorktree = {
    findMany: vi.fn(async () => opts.worktrees ?? []),
    updateMany: vi.fn(async () => ({ count: 0 })),
  };
  const client = {
    $queryRaw: vi.fn(async () => [{ nextSeq: 7 }]),
    chatThread: { update: vi.fn(async () => ({})) },
    threadWorktree, chatMessage,
    fleetJob: { findUnique: vi.fn(async () => ({ id: 'JP', threadId: 'T' })) },
    fleetCommand: { update: vi.fn(async () => ({})) },
  };
  return { prisma: { client } as never, chatMessage, threadWorktree, client };
}

describe('ThreadJobEffects.onInputAck publish ack note (review-deferred-lows US-005)', () => {
  it('US-005: a rejected publish ack matching no single worktree stores one system note and answers its live events', async () => {
    const h = publishNotePrisma();

    const events = await new ThreadJobEffects(h.prisma).onInputAck(publishCommand(), 'rejected', 'git_error');

    expect(h.chatMessage.create).toHaveBeenCalledExactlyOnceWith({ data: {
      threadId: 'T', seq: 7, role: 'system', status: 'complete',
      content: 'Runner refused a publish (git_error) that matches no worktree of this thread; it was not recorded.',
    } });
    expect(h.threadWorktree.updateMany).not.toHaveBeenCalled();
    expect(events.map((event) => event.type)).toEqual(['message', 'thread']);
    expect(events[0]).toMatchObject({ type: 'message', threadId: 'T', messageId: 'note1' });
    expect(events[1]).toMatchObject({ type: 'thread', threadId: 'T' });
  });

  it('US-005: cuts the detail to 64 characters and collapses each run of control or line separators to one space', async () => {
    const h = publishNotePrisma({ worktrees: [{ id: 'w1' }, { id: 'w2' }] });

    await new ThreadJobEffects(h.prisma).onInputAck(publishCommand(), 'rejected', `a\r\n\nb${'x'.repeat(70)}`);

    const calls = h.chatMessage.create.mock.calls as unknown as Array<[{ data: { content: string } }]>;
    // The five-character prefix plus 59 characters keeps 64 in total; the separator run collapses to one space.
    expect(calls[0]?.[0].data.content).toBe(
      `Runner refused a publish (a b${'x'.repeat(59)}) that matches no worktree of this thread; it was not recorded.`,
    );
  });

  it('US-005: a rejected publish ack resolving to exactly one worktree writes its lastWrite and no note', async () => {
    const h = publishNotePrisma({ worktrees: [{ id: 'W' }] });

    const events = await new ThreadJobEffects(h.prisma).onInputAck(publishCommand(), 'rejected', 'turn_running');

    expect(events).toEqual([]);
    expect(h.chatMessage.create).not.toHaveBeenCalled();
    expect(h.threadWorktree.updateMany).toHaveBeenCalledWith({ where: { id: 'W' }, data: expect.any(Object) });
  });

  it('US-005: a rejected publish ack with the publishing detail stores no note and returns no event', async () => {
    const h = publishNotePrisma({ worktrees: [{ id: 'w1' }, { id: 'w2' }] });

    await expect(new ThreadJobEffects(h.prisma).onInputAck(publishCommand(), 'rejected', 'publishing')).resolves.toEqual([]);
    expect(h.chatMessage.create).not.toHaveBeenCalled();
    expect(h.threadWorktree.updateMany).not.toHaveBeenCalled();
  });
});

const endedJob = (over: Partial<FleetJobRecord> = {}): FleetJobRecord => ({
  id: 'J', command: 'THREAD', threadId: 'T', state: 'CRASHED', ...over,
} as FleetJobRecord);

function endedPrisma(opts: { undelivered?: string; open?: Array<{ id: string }>; steering?: Array<{ id: string }>; session?: unknown } = {}) {
  const thread = { id: 'T', session: opts.session === undefined ? null : opts.session };
  const chatMessage = {
    // thread-steer US-003: the end reads the open batch first, then the messages still steering.
    findMany: vi.fn(async ({ where }: { where?: { status?: unknown } } = {}) =>
      where?.status === 'pending' ? [{ id: 'm1' }, { id: 'm2' }] :
        where?.status === 'steering' ? (opts.steering ?? []) : (opts.open ?? [])),
    updateMany: vi.fn(async () => ({ count: (opts.open ?? []).length })),
  };
  const chatThread = {
    findUnique: vi.fn(async () => thread),
    updateMany: vi.fn(async () => ({ count: 1 })),
    update: vi.fn(async () => thread),
  };
  const $queryRaw = vi.fn(async () => []);
  const fleetCommand = { findMany: vi.fn(async () => opts.undelivered ? [{ payload: { messageId: opts.undelivered } }] : []) };
  const client = { chatMessage, chatThread, fleetJob: {}, fleetCommand, $queryRaw };
  return { prisma: { client } as never, chatMessage, chatThread, fleetCommand, $queryRaw };
}

const liveSession = (over: Record<string, unknown> = {}) => ({
  jobId: 'J', state: 'live', resumed: true, contextReset: false, reason: null, at: '2026-10-13T07:00:00.000Z', ...over,
});

describe('ThreadJobEffects.onJobEnded (#264)', () => {
  it('resumes an undelivered follow-up and its joined messages after idle release', async () => {
    const { prisma, chatMessage, fleetCommand } = endedPrisma({ undelivered: 'm1' });
    const events = await new ThreadJobEffects(prisma).onJobEnded(endedJob({ state: 'COMPLETED', stateReason: 'idle', leaseEpoch: 2 }));
    expect(fleetCommand.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      jobId: 'J', leaseEpoch: 2, type: 'THREAD_INPUT', deliveredAt: null, ackedAt: null,
    } }));
    expect(chatMessage.updateMany).toHaveBeenCalledWith({
      where: { threadId: 'T', role: 'user', status: 'pending', OR: [{ id: { in: ['m1'] } }, { batchLeadId: { in: ['m1'] } }] },
      data: { status: 'waiting', batchLeadId: null, jobId: null, turnId: null },
    });
    expect(events.map(e => e.type)).toEqual(['message', 'message', 'thread']);
  });

  it('moves the pending and streaming messages to errored with the job state as the reason', async () => {
    const { prisma, chatMessage } = endedPrisma({ open: [{ id: 'm1' }, { id: 'm2' }] });
    await new ThreadJobEffects(prisma).onJobEnded(endedJob());
    expect(chatMessage.updateMany).toHaveBeenCalledWith({
      where: { threadId: 'T', status: { in: ['pending', 'streaming'] } },
      data: { status: 'errored', errorReason: 'crashed' },
    });
  });

  it.each([
    ['job variables: secret store unavailable', 'secret_store_unavailable'],
    ['job variables: too many or too large', 'variables_limit'],
    ['job variables: timeout', 'variables_timeout'],
    ['worktree_conflict', 'failed'],
  ])('a thread that failed with "%s" marks its message %s', async (stateReason, errorReason) => {
    const { prisma, chatMessage } = endedPrisma({ open: [{ id: 'm1' }] });
    await new ThreadJobEffects(prisma).onJobEnded(endedJob({ state: 'FAILED', stateReason }));
    expect(chatMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'errored', errorReason } }));
  });

  it('keeps the job state as the reason of a job that did not fail, whatever its reason says', async () => {
    const { prisma, chatMessage } = endedPrisma({ open: [{ id: 'm1' }] });
    await new ThreadJobEffects(prisma).onJobEnded(endedJob({ state: 'CANCELLED', stateReason: 'job variables: timeout' }));
    expect(chatMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'errored', errorReason: 'cancelled' } }));
  });

  it('returns a message event per moved message and a thread event, all for the job thread', async () => {
    const { prisma } = endedPrisma({ open: [{ id: 'm1' }, { id: 'm2' }] });
    const events = await new ThreadJobEffects(prisma).onJobEnded(endedJob());
    expect(events.map((e) => e.type)).toEqual(['message', 'message', 'thread']);
    expect(events[0]).toMatchObject({ type: 'message', messageId: 'm1', threadId: 'T' });
    expect(events[1]).toMatchObject({ type: 'message', messageId: 'm2', threadId: 'T' });
    expect(events[2]).toMatchObject({ type: 'thread', threadId: 'T' });
    for (const event of events) {
      expect(typeof event.id).toBe('string');
      expect(Number.isNaN(Date.parse(event.at))).toBe(false);
    }
  });

  it('still returns a thread event when no message was open', async () => {
    const { prisma } = endedPrisma({ open: [] });
    const events = await new ThreadJobEffects(prisma).onJobEnded(endedJob({ state: 'COMPLETED' }));
    expect(events.map((e) => e.type)).toEqual(['thread']);
  });

  it('publishes nothing and writes nothing for a non-THREAD job', async () => {
    const { prisma, chatMessage, chatThread } = endedPrisma({ open: [{ id: 'm1' }] });
    const events = await new ThreadJobEffects(prisma).onJobEnded(endedJob({ command: 'RUN' }));
    expect(events).toEqual([]);
    expect(chatMessage.updateMany).not.toHaveBeenCalled();
    expect(chatThread.update).not.toHaveBeenCalled();
  });

  it('closes a live session snapshot of this job as failed when the job crashed, keeping its resume flags', async () => {
    const { prisma, chatThread } = endedPrisma({ session: liveSession() });
    await new ThreadJobEffects(prisma).onJobEnded(endedJob({ state: 'CRASHED' }));
    expect(chatThread.update).toHaveBeenCalledWith({
      where: { id: 'T' },
      data: { session: expect.objectContaining({ jobId: 'J', state: 'failed', reason: 'crashed', resumed: true, contextReset: false }) },
    });
  });

  it('closes a live session snapshot of this job as closed when the job completed idle', async () => {
    const { prisma, chatThread } = endedPrisma({ session: liveSession() });
    await new ThreadJobEffects(prisma).onJobEnded(endedJob({ state: 'COMPLETED' }));
    expect(chatThread.update).toHaveBeenCalledWith({
      where: { id: 'T' },
      data: { session: expect.objectContaining({ jobId: 'J', state: 'closed', reason: 'completed' }) },
    });
  });

  it('closes the snapshot with the job stateReason and finishedAt when the transition set them', async () => {
    const { prisma, chatThread } = endedPrisma({ session: liveSession() });
    const finishedAt = new Date('2026-10-13T07:16:09.940Z');
    const events = await new ThreadJobEffects(prisma).onJobEnded(endedJob({ state: 'CRASHED', stateReason: 'runner silent', finishedAt }));
    expect(chatThread.update).toHaveBeenCalledWith({
      where: { id: 'T' },
      data: { session: expect.objectContaining({ state: 'failed', reason: 'runner silent', at: finishedAt.toISOString() }) },
    });
    expect(events.every((e) => e.at === finishedAt.toISOString())).toBe(true);
  });

  it('locks the thread row before it reads or writes the messages', async () => {
    const { prisma, chatMessage, $queryRaw } = endedPrisma({ open: [{ id: 'm1' }] });
    await new ThreadJobEffects(prisma).onJobEnded(endedJob());
    expect($queryRaw).toHaveBeenCalledTimes(1);
    expect($queryRaw.mock.invocationCallOrder[0]).toBeLessThan(chatMessage.findMany.mock.invocationCallOrder[0]);
  });

  it('leaves a snapshot the runner already closed untouched', async () => {
    const { prisma, chatThread } = endedPrisma({ session: liveSession({ state: 'closed', reason: 'idle' }) });
    await new ThreadJobEffects(prisma).onJobEnded(endedJob({ state: 'COMPLETED' }));
    expect(chatThread.update).not.toHaveBeenCalled();
  });

  it('leaves a live snapshot of a different job untouched', async () => {
    const { prisma, chatThread } = endedPrisma({ session: liveSession({ jobId: 'OTHER' }) });
    await new ThreadJobEffects(prisma).onJobEnded(endedJob({ state: 'CRASHED' }));
    expect(chatThread.update).not.toHaveBeenCalled();
  });

  it('writes nothing to the session when the thread has none', async () => {
    const { prisma, chatThread } = endedPrisma({ session: null });
    await new ThreadJobEffects(prisma).onJobEnded(endedJob());
    expect(chatThread.update).not.toHaveBeenCalled();
  });

  it('US-007 AC-10: clears the thread pendingApprovals as well as its pendingQuestion', async () => {
    const { prisma, chatThread } = endedPrisma({ open: [] });
    await new ThreadJobEffects(prisma).onJobEnded(endedJob({ state: 'CRASHED' }));
    expect(chatThread.updateMany).toHaveBeenCalledWith({
      where: { id: 'T' }, data: { pendingQuestion: Prisma.DbNull, pendingApprovals: Prisma.DbNull },
    });
  });
});

/**
 * thread-steer US-003: a steer acked rejected never reached the running turn, so its message waits for the next one,
 * and the check that would start that turn follows the acknowledging commit. A message no longer steering is a
 * replay: it changes nothing, like the fold's own replay protection.
 */
const steerAckCommand = (over: Partial<FleetCommandRecord> = {}): FleetCommandRecord => ({
  ...answerCommand(),
  type: FleetCommandType.THREAD_STEER,
  payload: { messageId: 'm1', text: 'go left' },
  ...over,
});

function steerPrisma(opts: { message?: { id: string; threadId: string; status: string } | null } = {}) {
  const message = opts.message === undefined ? { id: 'm1', threadId: 'T', status: 'steering' } : opts.message;
  const chatMessage = {
    findUnique: vi.fn(async () => message),
    // Prisma's own filter is the idempotence guard, so the fake honours the status in the where clause.
    updateMany: vi.fn(async ({ where, data }: { where: { id: string; status: string }; data: { status: string } }) => {
      if (!message || message.id !== where.id || message.status !== where.status) return { count: 0 };
      Object.assign(message, data);
      return { count: 1 };
    }),
  };
  const fleetCommand = { update: vi.fn(async () => ({})) };
  const client = { chatMessage, fleetCommand, fleetJob: { findUnique: vi.fn(async () => ({ id: 'J', threadId: 'T' })) } };
  return { prisma: { client } as never, message, chatMessage, fleetCommand };
}

/** A transaction manager whose callbacks run only when the test says the owning transaction committed. */
function deferringTx() {
  const pending: Array<() => void | Promise<void>> = [];
  const tx = {
    isInTransaction: () => true,
    afterCommit: (callback: () => void | Promise<void>) => { pending.push(callback); },
    run: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
  };
  const commit = async (): Promise<void> => { for (const callback of pending.splice(0)) await callback(); };
  return { tx, commit, pending };
}

describe('ThreadJobEffects.onInputAck for THREAD_STEER (thread-steer US-003)', () => {
  it('AC-5: a rejected steer ack turns its steering message waiting', async () => {
    const { prisma, chatMessage } = steerPrisma();

    await new ThreadJobEffects(prisma).onInputAck(steerAckCommand(), 'rejected', 'turn_over');

    expect(chatMessage.updateMany).toHaveBeenCalledWith({ where: { id: 'm1', status: 'steering' }, data: { status: 'waiting' } });
  });

  it('AC-5: the changed message and the thread are the live events a rejected steer ack returns', async () => {
    const { prisma } = steerPrisma();

    const events = await new ThreadJobEffects(prisma).onInputAck(steerAckCommand(), 'rejected', 'turn_over');

    expect(events.map((event) => event.type)).toEqual(['message', 'thread']);
    expect(events[0]).toMatchObject({ type: 'message', messageId: 'm1', threadId: 'T' });
    expect(events[1]).toMatchObject({ type: 'thread', threadId: 'T' });
  });

  it('AC-12: an ok steer ack rewrites the command payload to the message id and changes no status', async () => {
    const { prisma, chatMessage, fleetCommand } = steerPrisma();

    const events = await new ThreadJobEffects(prisma).onInputAck(steerAckCommand(), 'ok', '');

    expect(fleetCommand.update).toHaveBeenCalledWith({ where: { id: 'cmd1' }, data: { payload: { messageId: 'm1' } } });
    expect(chatMessage.updateMany).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('a rejected steer ack whose message is no longer steering changes nothing (a replay)', async () => {
    const { prisma, message, chatMessage } = steerPrisma({ message: { id: 'm1', threadId: 'T', status: 'steered' } });

    const events = await new ThreadJobEffects(prisma).onInputAck(steerAckCommand(), 'rejected', 'turn_over');

    expect(message.status).toBe('steered');
    expect(chatMessage.updateMany).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });
});

describe('ThreadJobEffects.onInputAck for a rejected THREAD_INPUT batch (thread-steer US-003)', () => {
  const inputAckCommand = (over: Partial<FleetCommandRecord> = {}): FleetCommandRecord =>
    answerCommand({ type: FleetCommandType.THREAD_INPUT, payload: { messageId: 'm1', text: 'lead' }, ...over });

  /** The input ack reads the lead (for its thread) and the messages joined to it before one bound write. */
  function inputPrisma(opts: { lead?: { id: string; threadId: string } | null; joined?: Array<{ id: string }> } = {}) {
    const chatMessage = {
      findUnique: vi.fn(async () => (opts.lead === undefined ? { id: 'm1', threadId: 'T' } : opts.lead)),
      findMany: vi.fn(async () => opts.joined ?? []),
      updateMany: vi.fn(async () => ({ count: 1 })),
    };
    const client = { chatMessage, fleetCommand: { update: vi.fn(async () => ({})) }, fleetJob: { findUnique: vi.fn(async () => ({ id: 'J', threadId: 'T' })) } };
    return { prisma: { client } as never, chatMessage };
  }

  it('returns a batch rejected during idle close to waiting', async () => {
    const { prisma, chatMessage } = inputPrisma({ joined: [{ id: 'm1' }, { id: 'm2' }] });
    await new ThreadJobEffects(prisma).onInputAck(inputAckCommand(), 'rejected', 'idle_released');
    expect(chatMessage.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: 'waiting', batchLeadId: null, jobId: null, turnId: null },
    }));
  });

  it('AC-14: errors the lead and every pending message joined to it', async () => {
    const { prisma, chatMessage } = inputPrisma({ joined: [{ id: 'm2' }] });

    const events = await new ThreadJobEffects(prisma).onInputAck(inputAckCommand(), 'rejected', 'input_failed');

    expect(chatMessage.findMany).toHaveBeenCalledWith({ where: { batchLeadId: 'm1', status: 'pending' }, select: { id: true } });
    expect(chatMessage.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['m1', 'm2'] } }, data: { status: 'errored', errorReason: 'input_failed' },
    });
    expect(events.map((event) => event.type)).toEqual(['message', 'message', 'thread']);
    expect(events[0]).toMatchObject({ type: 'message', messageId: 'm1', threadId: 'T' });
    expect(events[1]).toMatchObject({ type: 'message', messageId: 'm2', threadId: 'T' });
  });

  it('AC-14: an ok THREAD_INPUT ack errors nothing and returns no event', async () => {
    const { prisma, chatMessage } = inputPrisma({ joined: [{ id: 'm2' }] });

    const events = await new ThreadJobEffects(prisma).onInputAck(inputAckCommand(), 'ok', '');

    expect(chatMessage.updateMany).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });
});

describe('ThreadJobEffects.onJobEnded steering recovery (thread-steer US-003)', () => {
  it('AC-6: turns the steering messages waiting and keeps the ones already waiting', async () => {
    const { prisma, chatMessage } = endedPrisma({ open: [{ id: 'm3' }], steering: [{ id: 'm1' }] });

    const events = await new ThreadJobEffects(prisma).onJobEnded(endedJob({ state: 'COMPLETED' }));

    expect(chatMessage.updateMany).toHaveBeenCalledWith({ where: { threadId: 'T', status: 'steering' }, data: { status: 'waiting' } });
    expect(chatMessage.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ where: { threadId: 'T', status: 'waiting' } }));
    expect(events.map((event) => event.type)).toEqual(['message', 'message', 'thread']);
    expect(events[0]).toMatchObject({ type: 'message', threadId: 'T' });
  });
});

describe('ThreadJobEffects waiting check (thread-steer US-003)', () => {
  it('AC-11: the check for a rejected steer waits for the owning transaction to commit', async () => {
    const { prisma } = steerPrisma();
    const emitter = new EventEmitter2();
    const listener = vi.fn();
    emitter.on(THREAD_WAITING_CHECK, listener);
    const { tx, commit } = deferringTx();

    await new ThreadJobEffects(prisma, tx as never, emitter).onInputAck(steerAckCommand(), 'rejected', 'turn_over');

    expect(listener).not.toHaveBeenCalled();
    await commit();
    expect(listener).toHaveBeenCalledWith({ threadId: 'T' });
  });

  it('AC-10: ending a THREAD job asks for the check after that transition commits', async () => {
    const { prisma } = endedPrisma({ open: [] });
    const emitter = new EventEmitter2();
    const listener = vi.fn();
    emitter.on(THREAD_WAITING_CHECK, listener);
    const { tx, commit } = deferringTx();

    await new ThreadJobEffects(prisma, tx as never, emitter).onJobEnded(endedJob({ state: 'COMPLETED' }));
    expect(listener).not.toHaveBeenCalled();
    await commit();

    expect(listener).toHaveBeenCalledWith({ threadId: 'T' });
  });

  it('never asks for a check for a job that is not a THREAD job', async () => {
    const { prisma } = endedPrisma({ open: [] });
    const emitter = new EventEmitter2();
    const listener = vi.fn();
    emitter.on(THREAD_WAITING_CHECK, listener);

    await new ThreadJobEffects(prisma, undefined, emitter).onJobEnded(endedJob({ command: 'RUN' }));

    expect(listener).not.toHaveBeenCalled();
  });

  it('logs a failing check listener instead of throwing it into the committed caller', async () => {
    const { prisma } = steerPrisma();
    const emitter = new EventEmitter2();
    emitter.on(THREAD_WAITING_CHECK, () => { throw new Error('listener failed'); });
    const log = vi.spyOn(Logger.prototype, 'error');
    log.mockClear();

    await expect(new ThreadJobEffects(prisma, undefined, emitter).onInputAck(steerAckCommand(), 'rejected', 'turn_over')).resolves.toBeDefined();

    expect(log).toHaveBeenCalledWith(expect.stringContaining('listener failed'));
    log.mockRestore();
  });
});

describe('ThreadJobEffects and undelivered messages', () => {
  const hooks = () => ({ run: vi.fn(async () => undefined) });
  const inputCommand = answerCommand({ type: FleetCommandType.THREAD_INPUT, payload: { messageId: 'm1' } });
  const prismaWithInput = () => {
    const { client } = fakePrisma();
    Object.assign(client.chatMessage, {
      findUnique: vi.fn(async () => ({ id: 'm1', threadId: 'T' })),
      findMany: vi.fn(async () => [{ id: 'm2' }]),
    });
    return { client } as never;
  };

  it('reports a rejected input and the batch it led', async () => {
    const undelivered = hooks();

    await new ThreadJobEffects(prismaWithInput(), undefined, undefined, undelivered as never)
      .onInputAck(inputCommand, 'rejected', 'not_live');

    expect(undelivered.run).toHaveBeenCalledExactlyOnceWith('T', ['m1', 'm2']);
  });

  it('reports nothing for an accepted input', async () => {
    const undelivered = hooks();

    await new ThreadJobEffects(prismaWithInput(), undefined, undefined, undelivered as never)
      .onInputAck(inputCommand, 'ok', '');

    expect(undelivered.run).not.toHaveBeenCalled();
  });
});

import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '../../../generated/prisma/client';
import { THREAD_WAITING_CHECK } from '../thread-waiting-check.event';
import { currentBookkeepingReason, openAuditScope, noteAuditEntry } from '../../../action-context/audit-coverage';
import { PrismaThreadIngestRepository } from './prisma-thread-ingest.repository';
import type { ThreadIngestBatch } from './domain/thread-ingest.domain';
import type { ThreadLine } from './thread-line';

type Msg = {
  id: string; threadId: string; seq: number; jobId: string | null; turnId: string | null; role: string;
  content: string; status: string; errorReason: string | null; streamRound: number | null; streamRoundStart: number | null;
  /** thread-steer: the message whose turn this waiting message was joined into. */
  batchLeadId?: string | null;
  toolSummary?: unknown;
  pendingQuestion?: unknown;
  firstTextAt?: Date | null;
  turnEndedAt?: Date | null;
};

/** The filters the fold issues on `ChatMessage`, as the fake reads them. */
interface MsgWhere {
  threadId?: string;
  turnId?: string;
  jobId?: string;
  role?: string;
  id?: string | { in: string[] };
  batchLeadId?: string;
  status?: string | { in: string[] };
  OR?: Array<{ id?: string; batchLeadId?: string }>;
  toolSummary?: { array_contains: unknown[] };
}

const statusMatches = (status: MsgWhere['status'], value: string): boolean =>
  status === undefined || (typeof status === 'string' ? status === value : status.in.includes(value));

const matchesWhere = (m: Msg, where: MsgWhere): boolean =>
  (where.threadId === undefined || m.threadId === where.threadId)
  && (where.turnId === undefined || m.turnId === where.turnId)
  && (where.jobId === undefined || m.jobId === where.jobId)
  && (where.role === undefined || m.role === where.role)
  && (where.batchLeadId === undefined || m.batchLeadId === where.batchLeadId)
  && statusMatches(where.status, m.status)
  && (where.id === undefined || (typeof where.id === 'string' ? m.id === where.id : where.id.in.includes(m.id)))
  && (where.OR === undefined || where.OR.some((probe) =>
    (probe.id === undefined || probe.id === m.id) && (probe.batchLeadId === undefined || probe.batchLeadId === m.batchLeadId)));

/**
 * The rows a `findFirst` filter selects, newest seq first (the production approval query orders by seq desc). Honours
 * `toolSummary: { array_contains: [{ ... }] }` as Postgres JSON containment: an entry that has every key/value given.
 */
function matching(messages: Msg[], where: MsgWhere): Msg[] {
  return messages
    .filter((m) => matchesWhere(m, where))
    .filter((m) => {
      if (where.toolSummary === undefined) return true;
      const entries = (m.toolSummary as Array<Record<string, unknown>> | undefined) ?? [];
      return where.toolSummary.array_contains.some((probe) => entries.some((entry) =>
        Object.entries(probe as Record<string, unknown>).every(([key, value]) => entry[key] === value)));
    })
    .sort((a, b) => b.seq - a.seq);
}

/** An in-memory stand-in for the Prisma calls the fold makes. Enough to pin the fold's row effects. */
function fakeClient(opts: { command?: string; threadId?: string | null; nextSeq?: number; messages?: Msg[]; pendingQuestion?: unknown; pendingApprovals?: unknown; session?: unknown; resume?: boolean; writtenPaths?: string[]; jobState?: string; leaseEpoch?: number; runnerId?: string | null; runner?: { name: string; capabilities: unknown } | null; kind?: string; prNumber?: number | null } = {}) {
  const messages: Msg[] = [...(opts.messages ?? [])];
  const thread = {
    // 1c-b-D8: the session_started branch reads the thread's kind (PROJECT sessions get the code-tools notice).
    kind: opts.kind ?? 'REPO',
    id: 'T', nextSeq: opts.nextSeq ?? 2, lastActivityAt: new Date(0),
    pendingQuestion: (opts.pendingQuestion === undefined ? { requestId: 'q1' } : opts.pendingQuestion) as unknown,
    // thread-agents-modes US-007: the open session approvals the fold appends, resolves and clears.
    pendingApprovals: (opts.pendingApprovals ?? null) as unknown,
    session: (opts.session ?? null) as unknown,
  };
  // thread-grow-in-place US-016: the thread's only checkout row. Every write-path fold and the session's stale marks
  // land here; the thread row carries no write state of its own any more.
  const worktree = {
    id: 'W', threadId: 'T', repoId: 'R', feature: 'f', baseRef: 'main', specPath: '.nax/features/f/spec.md',
    writtenPaths: [...(opts.writtenPaths ?? [])] as string[],
    publishedSha: null as string | null,
    specPublished: false,
    lastWrite: null as unknown,
    stale: false,
    prUrl: null as string | null,
    prNumber: opts.prNumber ?? null,
    prError: null as string | null,
    prRequestedById: null as string | null,
    prRequestedByType: null as string | null,
    prReviewJobId: null as string | null,
    prReviewError: null as string | null,
    createdAt: new Date(0), updatedAt: new Date(0), repo: null as { owner: string; name: string } | null,
  };
  const turn = { resume: opts.resume ?? false };
  const job = { id: 'J', command: opts.command ?? 'THREAD', threadId: opts.threadId === undefined ? 'T' : opts.threadId, state: opts.jobState ?? 'RUNNING', leaseEpoch: opts.leaseEpoch ?? 1, runnerId: opts.runnerId ?? null };
  const cursor = { offset: 0n, skippedLines: 0 };
  const client = {
    // Row locks (SELECT ... FOR UPDATE) return nothing; the seq UPDATE returns the seq it took and advances the counter.
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
      if (!strings.join('').includes('"nextSeq"')) return [];
      const taken = Math.max(thread.nextSeq, Math.max(0, ...messages.map((m) => m.seq)) + 1);
      thread.nextSeq = taken + 1;
      return [{ nextSeq: taken }];
    }),
    fleetJob: { findUnique: vi.fn(async () => job) },
    fleetThreadTurn: { findUnique: vi.fn(async () => turn) },
    chatMessage: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; threadId_turnId_role?: unknown } }) => {
        if (where.id) return messages.find((m) => m.id === where.id) ?? null;
        return null;
      }),
      findFirst: vi.fn(async ({ where }: { where: MsgWhere }) => matching(messages, where)[0] ?? null),
      findMany: vi.fn(async ({ where, orderBy }: { where: MsgWhere; orderBy?: { seq?: 'asc' | 'desc' } }) => {
        const rows = messages.filter((m) => matchesWhere(m, where));
        // US-010: the batch hand-over names the lowest-`seq` joined message, so an ordered read honours `orderBy`.
        if (orderBy?.seq === 'asc') rows.sort((a, b) => a.seq - b.seq);
        if (orderBy?.seq === 'desc') rows.sort((a, b) => b.seq - a.seq);
        return rows;
      }),
      create: vi.fn(async ({ data }: { data: Partial<Msg> & { threadId: string } }) => {
        const row: Msg = {
          id: `m${messages.length + 1}`, jobId: null, turnId: null, role: 'user', content: '', status: 'pending',
          errorReason: null, streamRound: null, streamRoundStart: null, firstTextAt: null, turnEndedAt: null, seq: 0, ...data,
        };
        messages.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Msg> }) => {
        const row = messages.find((m) => m.id === where.id) as Msg;
        Object.assign(row, data);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: MsgWhere; data: Partial<Msg> }) => {
        const hit = messages.filter((m) => matchesWhere(m, where));
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      }),
    },
    chatThread: {
      findUnique: vi.fn(async () => ({ ...thread, worktrees: [{ ...worktree }] })),
      update: vi.fn(async ({ data }: { data: Partial<typeof thread> }) => {
        // Prisma rejects an update with no fields ("at least one field is required"), aborting the fold transaction.
        if (Object.keys(data).length === 0) throw new Error('chatThread.update: empty data');
        return Object.assign(thread, data);
      }),
    },
    threadIngestCursor: { upsert: vi.fn(async () => cursor) },
    // thread-grow-in-place US-016: the worktree row owns every write-state column. A write is applied to this thread's
    // only checkout; a session start's repo-filtered replace addresses worktrees by repository and is not.
    threadWorktree: {
      findMany: vi.fn(async () => [{ id: 'W' }]),
      updateMany: vi.fn(async ({ where, data }: { where: { id?: string; threadId?: string; repoId?: unknown }; data: Partial<typeof worktree> }) => {
        if (where.id === worktree.id || (where.threadId === 'T' && where.repoId === undefined)) Object.assign(worktree, data);
        return { count: 1 };
      }),
    },
    // 1b-D4: the runner's stored capabilities decide the tools notice; a job with no runner never reads this.
    runner: { findUnique: vi.fn(async () => opts.runner ?? null) },
    $executeRaw: vi.fn(async () => 0),
  };
  return { client, messages, thread, worktree };
}

function repoWith(client: unknown, audit = { record: vi.fn().mockResolvedValue(undefined) }, emitter = new EventEmitter2(), committed = () => {}, projectMcp: unknown = { replacePendingTools: vi.fn(async () => undefined) }, undelivered?: unknown): PrismaThreadIngestRepository {
  const prisma = { client } as never;
  const txManager = { run: async (fn: () => Promise<unknown>) => { const result = await fn(); committed(); return result; } } as never;
  return new PrismaThreadIngestRepository(prisma, txManager, { signal: vi.fn() } as never, audit as never, projectMcp as never, emitter, undelivered as never);
}

function batch(lines: ThreadLine[], overrides: Partial<ThreadIngestBatch> = {}): ThreadIngestBatch {
  return {
    jobId: 'J', leaseEpoch: 1, endOffset: 100, badLines: 0,
    lines: lines.map((line, i) => ({ line, endOffset: (i + 1) * 10 })),
    ...overrides,
  };
}

const start = (turnId = 't1'): ThreadLine => ({ type: 'turn_start', turnId });
const delta = (text: string, round = 1, turnId = 't1'): ThreadLine => ({ type: 'text_delta', turnId, round, text });
const reset = (round: number, turnId = 't1'): ThreadLine => ({ type: 'stream_reset', turnId, round });
const end = (over: Partial<Extract<ThreadLine, { type: 'turn_end' }>> = {}): ThreadLine => ({
  type: 'turn_end', turnId: 't1', status: 'completed', output: 'Final', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, ...over,
});

describe('thread publish events (US-012)', () => {
  const published: ThreadLine = { type: 'published', sha: 'b'.repeat(40), paths: ['docs/spec.md'], ignored: ['other'], specPresent: true };

  it('AC-1: emits each applied publication after commit using the job thread id', async () => {
    const { client } = fakeClient();
    const emitter = new EventEmitter2();
    let committed = false;
    const received: unknown[] = [];
    emitter.on('thread.spec.published', (event) => { expect(committed).toBe(true); received.push(event); });
    await repoWith(client, undefined, emitter, () => { committed = true; }).fold(batch([published]));
    expect(received).toEqual([{ threadId: 'T', repoId: 'R', sha: 'b'.repeat(40), paths: ['docs/spec.md'], previousSha: null, previousPrNumber: null }]);
  });

  it('US-002 AC-6: publication event carries PR metadata and a null previous PR number', async () => {
    const { client, worktree } = fakeClient();
    const emitter = new EventEmitter2();
    const received: unknown[] = [];
    emitter.on('thread.spec.published', (event) => received.push(event));
    const line: ThreadLine = { type: 'published', sha: 'b'.repeat(40), paths: ['docs/spec.md'], ignored: [], specPresent: true,
      pr: { url: 'https://github.com/o/r/pull/7', number: 7, created: true } };
    await repoWith(client, undefined, emitter).fold(batch([line]));
    expect(worktree).toMatchObject({ prUrl: 'https://github.com/o/r/pull/7', prNumber: 7, prError: null });
    expect(received).toEqual([{ threadId: 'T', repoId: 'R', sha: 'b'.repeat(40), paths: ['docs/spec.md'], previousSha: null,
      previousPrNumber: null, pr: line.pr }]);
  });

  it('US-002 AC-7: event snapshots the previous PR number before applying the publication', async () => {
    const { client } = fakeClient({ prNumber: 7 });
    const emitter = new EventEmitter2();
    const received: unknown[] = [];
    emitter.on('thread.spec.published', (event) => received.push(event));
    await repoWith(client, undefined, emitter).fold(batch([published]));
    expect(received).toEqual([{ threadId: 'T', repoId: 'R', sha: 'b'.repeat(40), paths: ['docs/spec.md'], previousSha: null, previousPrNumber: 7 }]);
  });

  it('US-002 AC-5: PR error preserves the existing PR URL and number', async () => {
    const { client, worktree } = fakeClient({ prNumber: 7 });
    worktree.prUrl = 'https://github.com/o/r/pull/7';
    await repoWith(client).fold(batch([{ ...(published as Extract<ThreadLine, { type: 'published' }>), pr: { error: 'push_failed' } }]));
    expect(worktree).toMatchObject({ prUrl: 'https://github.com/o/r/pull/7', prNumber: 7, prError: 'push_failed' });
  });

  it('US-002 AC-2: PR URL and number are set and the previous PR error is cleared', async () => {
    const { client, worktree } = fakeClient();
    worktree.prError = 'push_failed';
    await repoWith(client).fold(batch([{ ...(published as Extract<ThreadLine, { type: 'published' }>), pr: { url: 'https://github.com/o/r/pull/7', number: 7, created: true } }]));
    expect(worktree).toMatchObject({ prUrl: 'https://github.com/o/r/pull/7', prNumber: 7, prError: null });
  });

  it('AC-2: write_doc alone emits no publication', async () => {
    const { client } = fakeClient();
    const emitter = new EventEmitter2();
    const emit = vi.spyOn(emitter, 'emitAsync');
    await repoWith(client, undefined, emitter).fold(batch([{ type: 'write_doc', path: 'docs/spec.md', bytes: 10 }]));
    expect(emit).not.toHaveBeenCalled();
  });

  it('AC-13/14: listener failure is logged, metadata and live events survive, and later publications still emit', async () => {
    const { client, worktree } = fakeClient({ writtenPaths: ['docs/spec.md'], jobState: 'COMPLETED' });
    const emitter = new EventEmitter2();
    const listen = vi.fn().mockRejectedValueOnce(new Error('listener failed')).mockResolvedValue(undefined);
    emitter.on('thread.spec.published', listen);
    const log = vi.spyOn(Logger.prototype, 'error');
    log.mockClear();
    const result = await repoWith(client, undefined, emitter).fold(batch([published, published]));
    expect(listen).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('listener failed'));
    expect(worktree).toMatchObject({ publishedSha: 'b'.repeat(40), specPublished: true, writtenPaths: [],
      lastWrite: { kind: 'published', jobId: 'J', sha: 'b'.repeat(40), paths: ['docs/spec.md'], ignored: ['other'] } });
    expect(result).toMatchObject({ costChanged: false, events: [expect.objectContaining({ type: 'thread', threadId: 'T' })] });
  });

  it('AC-14: missing job returns the empty result and emits nothing', async () => {
    const { client } = fakeClient();
    client.fleetJob.findUnique.mockResolvedValueOnce(null as never);
    const emitter = new EventEmitter2();
    const emit = vi.spyOn(emitter, 'emitAsync');
    expect(await repoWith(client, undefined, emitter).fold(batch([published]))).toEqual({ costChanged: false, events: [] });
    expect(emit).not.toHaveBeenCalled();
  });

  it('does not emit when the transaction rolls back', async () => {
    const { client } = fakeClient();
    client.threadIngestCursor.upsert.mockRejectedValueOnce(new Error('rollback'));
    const emitter = new EventEmitter2();
    const emit = vi.spyOn(emitter, 'emitAsync');
    await expect(repoWith(client, undefined, emitter).fold(batch([published]))).rejects.toThrow('rollback');
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('PrismaThreadIngestRepository turn timings (US-001)', () => {
  afterEach(() => vi.useRealTimers());

  it('AC-1: initializes timing fields to null on turn_start', async () => {
    const { client, messages } = fakeClient();
    await repoWith(client).fold(batch([start()]));
    expect(client.chatMessage.create.mock.calls[0]?.[0].data).toMatchObject({ firstTextAt: null, turnEndedAt: null });
    expect(messages[0]).toMatchObject({ firstTextAt: null, turnEndedAt: null });
  });

  it('AC-2: stamps the first non-empty text delta at API fold time', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T10:00:03.200Z'));
    const { client, messages } = fakeClient();
    await repoWith(client).fold(batch([start(), delta('Hi')]));
    expect(messages[0]?.firstTextAt).toEqual(new Date('2026-12-17T10:00:03.200Z'));
  });

  it('AC-3: later text deltas do not update firstTextAt', async () => {
    vi.useFakeTimers();
    const { client, messages } = fakeClient();
    const repo = repoWith(client);
    vi.setSystemTime(new Date('2026-12-17T10:00:03.200Z'));
    await repo.fold(batch([start(), delta('Hi')]));
    client.chatMessage.update.mockClear();
    vi.setSystemTime(new Date('2026-12-17T10:00:04.000Z'));
    await repo.fold(batch([delta(' again')]));
    expect(client.chatMessage.update.mock.calls[0]?.[0].data).not.toHaveProperty('firstTextAt');
    expect(messages[0]?.firstTextAt).toEqual(new Date('2026-12-17T10:00:03.200Z'));
  });

  it('AC-4: empty text does not stamp firstTextAt', async () => {
    const { client, messages } = fakeClient();
    await repoWith(client).fold(batch([start(), delta('')]));
    expect(messages[0]?.firstTextAt).toBeNull();
  });

  it('AC-5: stamps completed turn_end at API fold time', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T10:00:41.000Z'));
    const { client, messages } = fakeClient();
    await repoWith(client).fold(batch([start(), end()]));
    expect(messages[0]?.turnEndedAt).toEqual(new Date('2026-12-17T10:00:41.000Z'));
  });

  it.each(['errored', 'cancelled'] as const)('AC-6: stamps %s turn_end', async (status) => {
    vi.useFakeTimers();
    const now = new Date('2026-12-17T10:00:41.000Z');
    vi.setSystemTime(now);
    const { client, messages } = fakeClient();
    await repoWith(client).fold(batch([start(), end({ status, output: '' })]));
    expect(messages[0]?.turnEndedAt).toEqual(now);
  });

  it('AC-7: repeated turn_end preserves the first turnEndedAt and omits it from update data', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T10:00:42.000Z'));
    const existing = new Date('2026-12-17T10:00:41.000Z');
    const { client, messages } = fakeClient({ messages: [{ id: 'm1', threadId: 'T', seq: 1, jobId: 'J', turnId: 't1', role: 'assistant', content: '', status: 'streaming', errorReason: null, streamRound: null, streamRoundStart: null, turnEndedAt: existing }] });
    await repoWith(client).fold(batch([end()]));
    expect(client.chatMessage.update.mock.calls[0]?.[0].data).not.toHaveProperty('turnEndedAt');
    expect(messages[0]?.turnEndedAt).toEqual(existing);
  });
});

describe('PrismaThreadIngestRepository.fold (US-003)', () => {
  it.each([
    ['non-THREAD job', { command: 'RUN' }],
    ['THREAD job without a thread id', { threadId: null }],
  ])('skips a %s without creating an ingest cursor or events', async (_description, options) => {
    const { client } = fakeClient(options);
    const result = await repoWith(client).fold(batch([start('t1')]));
    expect(client.threadIngestCursor.upsert).not.toHaveBeenCalled();
    expect(result).toEqual({ costChanged: false, events: [] });
  });

  it('US-003 AC1: turn_start inserts a streaming assistant message at the next seq with jobId and turnId', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([start('t1')]));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ role: 'assistant', status: 'streaming', content: '', seq: 2, jobId: 'J', turnId: 't1' });
  });

  it('US-003 AC1: turn_start advances the thread nextSeq so the next message gets a fresh seq', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([start('t1')]));
    expect(thread.nextSeq).toBe(3);
  });

  it('US-003 AC2: text_delta appends its text to the turn message content', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([start('t1')]));
    await repo.fold(batch([delta('Hel')]));
    await repo.fold(batch([delta('lo')]));
    expect(messages[0]?.content).toBe('Hello');
  });

  it('US-003 AC3: stream_reset of the same round cuts the content back to where the round began', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([start('t1'), delta('abc'), reset(1), delta('xyz')]));
    expect(messages[0]?.content).toBe('xyz');
  });

  it('US-003 AC4: stream_reset of a later round keeps the text of the earlier round', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([start('t1'), delta('one '), delta('two', 2), reset(2), delta('TWO', 2)]));
    expect(messages[0]?.content).toBe('one TWO');
  });

  it('US-008: audits each folded turn_end and skips a turn_end without its assistant message', async () => {
    const { client } = fakeClient({ nextSeq: 2 });
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const repo = repoWith(client, audit);
    await repo.fold(batch([start('t1'), end(), start('t2'), end({ turnId: 't2', status: 'cancelled' })]));
    expect(audit.record).toHaveBeenCalledTimes(2);
    expect(audit.record).toHaveBeenNthCalledWith(1, { key: 'system.thread.ingest', resourceType: 'thread', resourceId: 'T', projectId: undefined, summary: 'turn ended completed' });
    const { client: noMessageClient } = fakeClient();
    const noMessageAudit = { record: vi.fn().mockResolvedValue(undefined) };
    await repoWith(noMessageClient, noMessageAudit).fold(batch([end({ turnId: 'missing' })]));
    expect(noMessageAudit.record).not.toHaveBeenCalled();
  });

  it('US-003 AC5: a completed turn_end with output replaces the content and sets status complete', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([start('t1'), delta('partial')]));
    await repo.fold(batch([end({ status: 'completed', output: 'Final' })]));
    expect(messages[0]).toMatchObject({ content: 'Final', status: 'complete' });
  });

  it('US-003 AC6: a cancelled turn_end keeps the streamed content and sets status cancelled', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([start('t1'), delta('partial')]));
    await repo.fold(batch([end({ status: 'cancelled', output: '' })]));
    expect(messages[0]).toMatchObject({ content: 'partial', status: 'cancelled' });
  });

  it('replaces provisional model rejection JSON with a localizable reason', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([start('t1'), delta('{"type":"error"}'),
      end({ status: 'errored', output: '', error: { code: 'model_not_found', message: 'provider error' } })]));
    expect(messages[0]).toMatchObject({ status: 'errored', content: '', errorReason: 'model_not_found' });
  });

  it('US-003 AC7: an errored turn_end sets status errored and errorReason to the error message', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([start('t1')]));
    await repo.fold(batch([end({ status: 'errored', output: '', error: { code: 'E', message: 'boom' } })]));
    expect(messages[0]).toMatchObject({ status: 'errored', errorReason: 'boom' });
  });

  it('US-003 AC7: an errored turn_end without an error message falls back to the error code', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([start('t1')]));
    await repo.fold(batch([end({ status: 'errored', output: '', error: { code: 'E' } })]));
    expect(messages[0]).toMatchObject({ status: 'errored', errorReason: 'E' });
  });

  it('US-003 AC7: an errored turn_end truncates errorReason to 200 characters', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([start('t1')]));
    await repo.fold(batch([end({ status: 'errored', output: '', error: { message: 'x'.repeat(300) } })]));
    expect(messages[0]?.errorReason).toHaveLength(200);
  });

  it('US-003 AC8: replaying text_delta lines over a message does not duplicate text after a turn_start', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([start('t1'), delta('Hello')]));
    expect(messages[0]?.content).toBe('Hello');
    expect(messages).toHaveLength(1);
  });

  it('US-003 AC10: text_delta for a turn with no turn_start creates no message', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([delta('x', 0, 't9')]));
    expect(messages).toHaveLength(0);
  });

  it('US-003 AC11: a second turn_start for the same turnId creates no second assistant message', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([start('t1')]));
    await repo.fold(batch([start('t1')]));
    expect(messages.filter((m) => m.turnId === 't1' && m.role === 'assistant')).toHaveLength(1);
  });

  it('US-003 AC9: a turn_end on a message already errored keeps status errored and sets the content', async () => {
    const { client, messages } = fakeClient({
      nextSeq: 2,
      messages: [{ id: 'm1', threadId: 'T', seq: 2, jobId: 'J', turnId: 't1', role: 'assistant', content: 'partial', status: 'errored', errorReason: 'crashed', streamRound: 1, streamRoundStart: 0 }],
    });
    await repoWith(client).fold(batch([end({ status: 'completed', output: 'Late' })]));
    expect(messages[0]).toMatchObject({ status: 'errored', content: 'Late' });
  });

  it('US-003 turn_end rule: a turn_end clears the pending question and sets lastActivityAt', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2 });
    const before = thread.lastActivityAt;
    await repoWith(client).fold(batch([start('t1'), end()]));
    expect(thread.pendingQuestion).toBe(Prisma.DbNull);
    expect(thread.lastActivityAt.getTime()).toBeGreaterThan(before.getTime());
  });
});

const tool = (callId: string, input: unknown = { pattern: 'foo' }, turnId = 't1'): ThreadLine => ({ type: 'tool_call', turnId, callId, name: 'search_repo', input });
const result = (callId: string, isError: boolean, preview: string, turnId = 't1'): ThreadLine => ({ type: 'tool_result', turnId, callId, isError, preview });
const question = (over: Partial<Extract<ThreadLine, { type: 'question' }>> = {}): ThreadLine => ({
  type: 'question', turnId: 't1', requestId: 'q1', text: 'Which repo?', expiresAt: '2026-10-14T01:00:00.000Z', answerable: true, ...over,
});
const sessionStarted = (over: Partial<Extract<ThreadLine, { type: 'session_started' }>> = {}): ThreadLine => ({
  type: 'session_started', at: '2026-10-14T00:00:00.000Z', resumed: false, ...over,
});

describe('PrismaThreadIngestRepository.fold tools and approvals (US-004)', () => {
  it('US-004 AC1: a tool_call adds a toolSummary entry to the turn message', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([start('t1'), tool('c1')]));
    expect(messages[0]?.toolSummary).toEqual([
      { callId: 'c1', name: 'search_repo', input: '{"pattern":"foo"}', isError: null, preview: '', decidedBy: null },
    ]);
  });

  it('US-004 AC2: a tool_result sets isError and preview on that entry', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([start('t1'), tool('c1'), result('c1', true, 'refused')]));
    expect(messages[0]?.toolSummary).toEqual([
      expect.objectContaining({ callId: 'c1', isError: true, preview: 'refused' }),
    ]);
  });

  it('US-004 AC6: approval_requested then approval_resolved sets decidedBy on the entry for its callId', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([start('t1'), tool('c1')]));
    await repo.fold(batch([{ type: 'approval_requested', requestId: 'a1', callId: 'c1' }]));
    await repo.fold(batch([{ type: 'approval_resolved', requestId: 'a1', decidedBy: 'profile' }]));
    expect(messages[0]?.toolSummary).toEqual([expect.objectContaining({ callId: 'c1', decidedBy: 'profile' })]);
  });

  it('US-004 AC7: an answerable question for an unknown turn is skipped without changing pendingQuestion', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, pendingQuestion: null });
    const result = await repoWith(client).fold(batch([question({ turnId: 't9' })]));
    expect(thread.pendingQuestion).toBeNull();
    expect(client.threadIngestCursor.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ skippedLines: { increment: 1 } }),
    }));
    expect(result.events).toEqual([]);
  });

  it('US-004 AC7: an answerable question sets pendingQuestion to requestId, text and expiresAt', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, pendingQuestion: null });
    await repoWith(client).fold(batch([start('t1'), question()]));
    expect(thread.pendingQuestion).toEqual({ requestId: 'q1', text: 'Which repo?', expiresAt: '2026-10-14T01:00:00.000Z' });
  });

  it('US-004 AC8: an informational question leaves pendingQuestion null and adds an ask_human entry', async () => {
    const { client, thread, messages } = fakeClient({ nextSeq: 2, pendingQuestion: null });
    await repoWith(client).fold(batch([start('t1'), question({ answerable: false })]));
    expect(thread.pendingQuestion).toBeNull();
    expect(messages[0]?.toolSummary).toEqual([
      { callId: 'q1', name: 'ask_human', input: '', isError: null, preview: 'Which repo?', decidedBy: null },
    ]);
  });

  it('US-004 AC9: turn_end clears an answered pendingQuestion', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, pendingQuestion: null });
    const repo = repoWith(client);
    await repo.fold(batch([start('t1'), question()]));
    await repo.fold(batch([end()]));
    expect(thread.pendingQuestion).toBe(Prisma.DbNull);
  });

  it('US-004 AC12: session_started sets the thread session to a live session with resumed and contextReset false', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).toEqual({ jobId: 'J', state: 'live', resumed: false, contextReset: false, reason: null, at: '2026-10-14T00:00:00.000Z' });
  });

  it('US-004 AC13: session_started with resumed false sets contextReset when the turn was a resume', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, resume: true });
    await repoWith(client).fold(batch([sessionStarted({ resumed: false })]));
    expect(thread.session).toMatchObject({ resumed: false, contextReset: true });
  });

  it('US-004 AC13: session_started with resumed true on a resume turn does not set contextReset', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, resume: true });
    await repoWith(client).fold(batch([sessionStarted({ resumed: true })]));
    expect(thread.session).toMatchObject({ resumed: true, contextReset: false });
  });

  it('#265: a session_started folded after its job ended keeps the closed session snapshot', async () => {
    const closed = { jobId: 'J', state: 'failed', resumed: false, contextReset: false, reason: 'runner silent', at: '2026-10-14T00:01:00.000Z' };
    const { client, thread } = fakeClient({ nextSeq: 2, jobState: 'CRASHED', session: closed });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).toEqual(closed);
  });

  it('#265: a session_started folded after its job ended still advances the cursor', async () => {
    const { client } = fakeClient({ nextSeq: 2, jobState: 'COMPLETED' });
    await repoWith(client).fold(batch([sessionStarted()], { endOffset: 42 }));
    expect(client.threadIngestCursor.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: expect.objectContaining({ offset: 42n }) }));
  });

  it('#265: a session_started from an earlier lease of a requeued job keeps the stored session', async () => {
    const closed = { jobId: 'J', state: 'failed', resumed: false, contextReset: false, reason: 'runner silent', at: '2026-10-14T00:01:00.000Z' };
    const { client, thread } = fakeClient({ nextSeq: 2, jobState: 'QUEUED', leaseEpoch: 2, session: closed });
    await repoWith(client).fold(batch([sessionStarted()], { leaseEpoch: 1 }));
    expect(thread.session).toEqual(closed);
  });

  it('#265: a late session_closed of an older job keeps a newer job\'s live session', async () => {
    const live = { jobId: 'J2', state: 'live', resumed: true, contextReset: false, reason: null, at: '2026-10-14T00:02:00.000Z' };
    const { client, thread } = fakeClient({ nextSeq: 2, jobState: 'COMPLETED', session: live });
    await repoWith(client).fold(batch([{ type: 'session_closed', reason: 'idle' }]));
    expect(thread.session).toEqual(live);
  });

  it('#265: a late session_failed of an older job leaves a newer job\'s pending messages alone', async () => {
    const live = { jobId: 'J2', state: 'live', resumed: false, contextReset: false, reason: null, at: '2026-10-14T00:02:00.000Z' };
    const { client, thread } = fakeClient({ nextSeq: 2, jobState: 'CRASHED', session: live });
    await repoWith(client).fold(batch([{ type: 'session_failed', reason: 'runner_restart' }]));
    expect(thread.session).toEqual(live);
    expect(client.chatMessage.updateMany).not.toHaveBeenCalled();
  });

  it('US-004 AC14: session_failed sets the session state failed and its reason', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([{ type: 'session_failed', reason: 'model_unknown' }]));
    expect(thread.session).toMatchObject({ jobId: 'J', state: 'failed', reason: 'model_unknown', resumed: false, contextReset: false });
  });

  it('session_failed reports the messages it errored as undelivered', async () => {
    const { client } = fakeClient({
      nextSeq: 1,
      messages: [
        { id: 'm1', threadId: 'T', seq: 1, jobId: null, turnId: null, role: 'user', content: 'hi', status: 'pending', errorReason: null, streamRound: null, streamRoundStart: null },
      ],
    });
    const undelivered = { run: vi.fn(async () => undefined) };

    await repoWith(client, undefined, undefined, undefined, undefined, undelivered)
      .fold(batch([{ type: 'session_failed', reason: 'model_unknown' }]));

    expect(undelivered.run).toHaveBeenCalledExactlyOnceWith('T', ['m1']);
  });

  it('US-004 AC14: session_failed errors the pending and streaming messages and keeps their content', async () => {
    const { client, messages } = fakeClient({
      nextSeq: 2,
      messages: [
        { id: 'm1', threadId: 'T', seq: 1, jobId: null, turnId: null, role: 'user', content: 'hi', status: 'pending', errorReason: null, streamRound: null, streamRoundStart: null },
        { id: 'm2', threadId: 'T', seq: 2, jobId: 'J', turnId: 't1', role: 'assistant', content: 'partial', status: 'streaming', errorReason: null, streamRound: 1, streamRoundStart: 0 },
      ],
    });
    const result = await repoWith(client).fold(batch([{ type: 'session_failed', reason: 'model_unknown' }]));
    expect(messages[0]).toMatchObject({ status: 'errored', errorReason: 'model_unknown', content: 'hi' });
    expect(messages[1]).toMatchObject({ status: 'errored', errorReason: 'model_unknown', content: 'partial' });
    expect(result.events.filter((event) => event.type === 'message').map((event) => event.messageId)).toEqual(['m1', 'm2']);
    expect(result.events.some((event) => event.type === 'thread')).toBe(true);
  });

  it('US-004 AC15: session_closed sets the session state closed with its reason', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, session: { jobId: 'J', state: 'live', resumed: false, contextReset: false, reason: null, at: 'A' } });
    await repoWith(client).fold(batch([{ type: 'session_closed', reason: 'idle' }]));
    expect(thread.session).toMatchObject({ state: 'closed', reason: 'idle', resumed: false });
  });

  it('US-004 AC6: approval_resolved updates the newest message when two messages hold the same requestId', async () => {
    const holds = (id: string, seq: number) => ({ id, threadId: 'T', seq, jobId: 'J', turnId: `t${seq}`, role: 'assistant', content: '', status: 'complete', errorReason: null, streamRound: null, streamRoundStart: null, toolSummary: [{ callId: 'c1', name: 'x', input: '', isError: null, preview: '', decidedBy: null, requestId: 'a1' }] });
    const { client, messages } = fakeClient({ nextSeq: 9, messages: [holds('old', 2), holds('new', 7)] });
    await repoWith(client).fold(batch([{ type: 'approval_resolved', requestId: 'a1', decidedBy: 'profile' }]));
    expect(messages.find((m) => m.id === 'new')?.toolSummary).toEqual([expect.objectContaining({ decidedBy: 'profile' })]);
    expect(messages.find((m) => m.id === 'old')?.toolSummary).toEqual([expect.objectContaining({ decidedBy: null })]);
  });

  it('US-004 AC6: approval_requested links a requestId to the message that holds the callId', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([start('t1'), tool('c1')]));
    await repo.fold(batch([{ type: 'approval_requested', requestId: 'a1', callId: 'c1' }]));
    expect(messages[0]?.toolSummary).toEqual([expect.objectContaining({ callId: 'c1', requestId: 'a1' })]);
  });

  it('US-004 AC8: an informational question for an unknown turn counts one skipped line and adds no entry', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([question({ turnId: 't9', answerable: false })]));
    expect(messages).toHaveLength(0);
    expect(client.threadIngestCursor.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ skippedLines: { increment: 1 } }),
    }));
  });

  it('US-004 AC15: a close for a new job does not carry the previous job resumed or contextReset flags', async () => {
    const { client, thread } = fakeClient({
      nextSeq: 2,
      session: { jobId: 'OLD', state: 'live', resumed: true, contextReset: true, reason: null, at: 'A' },
    });
    await repoWith(client).fold(batch([{ type: 'session_closed', reason: 'idle' }]));
    expect(thread.session).toEqual({ jobId: 'J', state: 'closed', resumed: false, contextReset: false, reason: 'idle', at: expect.any(String) });
  });

  it('US-004 AC15: a close for the same job keeps its resumed and contextReset flags', async () => {
    const { client, thread } = fakeClient({
      nextSeq: 2,
      session: { jobId: 'J', state: 'live', resumed: true, contextReset: false, reason: null, at: 'A' },
    });
    await repoWith(client).fold(batch([{ type: 'session_closed', reason: 'idle' }]));
    expect(thread.session).toMatchObject({ jobId: 'J', state: 'closed', resumed: true, contextReset: false });
  });

  it('US-004 AC7: an answerable question text is cut to 2048 characters, never splitting a surrogate pair', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, pendingQuestion: null });
    const text = `${'a'.repeat(2047)}😀tail`;
    await repoWith(client).fold(batch([start('t1'), question({ text })]));
    const stored = (thread.pendingQuestion as { text: string }).text;
    expect([...stored]).toHaveLength(2048);
    expect(stored.endsWith('😀')).toBe(true);
  });

  it('US-004 AC15: session_closed with no prior session sets resumed and contextReset false', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([{ type: 'session_closed', reason: 'idle' }]));
    expect(thread.session).toMatchObject({ state: 'closed', reason: 'idle', resumed: false, contextReset: false });
  });
});

describe('PrismaThreadIngestRepository.fold tools notice (US-005)', () => {
  it('AC-14: a runner whose stored capabilities lack kodaTools names itself on the live session', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, runnerId: 'r1', runner: { name: 'wk-mac', capabilities: { threadBackends: { native: ['m1'], acp: [] } } } });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).toEqual({
      jobId: 'J', state: 'live', resumed: false, contextReset: false, reason: null, at: '2026-10-14T00:00:00.000Z',
      kodaToolsUnavailableOn: 'wk-mac',
    });
    expect(client.runner.findUnique).toHaveBeenCalledWith({ where: { id: 'r1' }, select: { name: true, capabilities: true } });
  });

  it('AC-15: a runner with kodaTools stores the session with no notice key', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, runnerId: 'r1', runner: { name: 'wk-mac', capabilities: { kodaTools: true } } });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).not.toHaveProperty('kodaToolsUnavailableOn');
    expect(thread.session).toMatchObject({ jobId: 'J', state: 'live' });
  });

  it('stores no notice for a job with no runner, and never reads one', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, runnerId: null });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).not.toHaveProperty('kodaToolsUnavailableOn');
    expect(client.runner.findUnique).not.toHaveBeenCalled();
  });

  it('stores no notice when the runner row is gone', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, runnerId: 'r1', runner: null });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).not.toHaveProperty('kodaToolsUnavailableOn');
  });

  it('reads any other capabilities object as "no kodaTools"', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, runnerId: 'r1', runner: { name: 'wk-mac', capabilities: null } });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).toMatchObject({ kodaToolsUnavailableOn: 'wk-mac' });
  });

  it('keeps the stale-start catch-up guard: no notice is written for a start after the job ended (AC-19)', async () => {
    const closed = { jobId: 'J', state: 'failed', resumed: false, contextReset: false, reason: 'runner silent', at: '2026-10-14T00:01:00.000Z' };
    const { client, thread } = fakeClient({ nextSeq: 2, jobState: 'CRASHED', session: closed, runnerId: 'r1', runner: { name: 'wk-mac', capabilities: {} } });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).toEqual(closed);
    expect(client.runner.findUnique).not.toHaveBeenCalled();
  });

  it.each(['session_closed', 'session_failed'] as const)('carries an existing notice through a %s', async (type) => {
    const { client, thread } = fakeClient({
      nextSeq: 2,
      session: { jobId: 'J', state: 'live', resumed: false, contextReset: false, reason: null, at: 'A', kodaToolsUnavailableOn: 'wk-mac' },
    });
    await repoWith(client).fold(batch([{ type, reason: 'idle' }]));
    expect(thread.session).toMatchObject({ jobId: 'J', kodaToolsUnavailableOn: 'wk-mac' });
  });
});

describe('PrismaThreadIngestRepository.fold project code notice (US-003)', () => {
  it('AC-9: a PROJECT session on a runner whose capabilities lack projectCode names the runner', async () => {
    const { client, thread } = fakeClient({
      nextSeq: 2, kind: 'PROJECT', runnerId: 'r1', runner: { name: 'wk-mac', capabilities: { kodaTools: true } },
    });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).toEqual({
      jobId: 'J', state: 'live', resumed: false, contextReset: false, reason: null, at: '2026-10-14T00:00:00.000Z',
      projectCodeUnavailableOn: 'wk-mac',
    });
    expect(client.chatThread.findUnique).toHaveBeenCalledWith({ where: { id: 'T' }, select: { kind: true } });
  });

  it('AC-9: records the notice beside the koda tools notice when neither capability is advertised', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, kind: 'PROJECT', runnerId: 'r1', runner: { name: 'wk-mac', capabilities: {} } });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).toMatchObject({ kodaToolsUnavailableOn: 'wk-mac', projectCodeUnavailableOn: 'wk-mac' });
  });

  it('AC-10: a PROJECT session on a runner with projectCode stores no notice', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, kind: 'PROJECT', runnerId: 'r1', runner: { name: 'wk-mac', capabilities: { projectCode: true } } });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).not.toHaveProperty('projectCodeUnavailableOn');
    expect(thread.session).toMatchObject({ jobId: 'J', state: 'live' });
  });

  it('AC-10: a REPO session on a runner without projectCode stores no notice', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, kind: 'REPO', runnerId: 'r1', runner: { name: 'wk-mac', capabilities: {} } });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).not.toHaveProperty('projectCodeUnavailableOn');
    expect(thread.session).toMatchObject({ jobId: 'J', state: 'live', kodaToolsUnavailableOn: 'wk-mac' });
  });

  it('stores no notice for a PROJECT thread on a job with no runner, and never reads the kind', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, kind: 'PROJECT', runnerId: null });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).not.toHaveProperty('projectCodeUnavailableOn');
    expect(client.chatThread.findUnique).not.toHaveBeenCalled();
  });

  it('stores a projectCode: false value as "no projectCode"', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, kind: 'PROJECT', runnerId: 'r1', runner: { name: 'wk-mac', capabilities: { projectCode: false } } });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).toMatchObject({ projectCodeUnavailableOn: 'wk-mac' });
  });

  it('AC-11: a close of that session keeps the notice', async () => {
    const { client, thread } = fakeClient({
      nextSeq: 2, kind: 'PROJECT',
      session: { jobId: 'J', state: 'live', resumed: false, contextReset: false, reason: null, at: 'A', projectCodeUnavailableOn: 'wk-mac' },
    });
    await repoWith(client).fold(batch([{ type: 'session_closed', reason: 'idle' }]));
    expect(thread.session).toMatchObject({ jobId: 'J', state: 'closed', projectCodeUnavailableOn: 'wk-mac' });
  });

  it('AC-11: a failure of that session keeps the notice', async () => {
    const { client, thread } = fakeClient({
      nextSeq: 2, kind: 'PROJECT',
      session: { jobId: 'J', state: 'live', resumed: false, contextReset: false, reason: null, at: 'A', projectCodeUnavailableOn: 'wk-mac' },
    });
    await repoWith(client).fold(batch([{ type: 'session_failed', reason: 'session_error' }]));
    expect(thread.session).toMatchObject({ jobId: 'J', state: 'failed', projectCodeUnavailableOn: 'wk-mac' });
  });

  it('a close for another job does not inherit the previous job notice', async () => {
    const { client, thread } = fakeClient({
      nextSeq: 2,
      session: { jobId: 'old-job', state: 'live', resumed: false, contextReset: false, reason: null, at: 'A', projectCodeUnavailableOn: 'wk-mac' },
    });
    await repoWith(client).fold(batch([{ type: 'session_closed', reason: 'idle' }]));
    expect(thread.session).not.toHaveProperty('projectCodeUnavailableOn');
  });

  it('keeps the stale-start catch-up guard: no notice for a start after the job ended', async () => {
    const closed = { jobId: 'J', state: 'failed', resumed: false, contextReset: false, reason: 'runner silent', at: '2026-10-14T00:01:00.000Z' };
    const { client, thread } = fakeClient({ nextSeq: 2, jobState: 'CRASHED', kind: 'PROJECT', session: closed, runnerId: 'r1', runner: { name: 'wk-mac', capabilities: {} } });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).toEqual(closed);
  });
});

const writeDoc = (path: string, at?: string): ThreadLine => ({ type: 'write_doc', path, bytes: 1, ...(at ? { at } : {}) });
const published = (over: Partial<Extract<ThreadLine, { type: 'published' }>> = {}): ThreadLine => ({
  type: 'published', sha: 'a'.repeat(40), paths: ['docs/a.md'], ignored: [], specPresent: true, ...over,
});

describe('PrismaThreadIngestRepository.fold write-path lines (US-002)', () => {
  it('US-002 AC-9: two write_doc lines for one path and one for another leave writtenPaths in first-seen order', async () => {
    const { client, worktree } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([writeDoc('docs/a.md'), writeDoc('docs/a.md'), writeDoc('docs/b.md')]));
    expect(worktree.writtenPaths).toEqual(['docs/a.md', 'docs/b.md']);
  });

  it('US-002 AC-9: write_doc lines append to the paths already on the worktree across folds', async () => {
    const { client, worktree } = fakeClient({ nextSeq: 2, writtenPaths: ['docs/a.md'] });
    const repo = repoWith(client);
    await repo.fold(batch([writeDoc('docs/b.md')]));
    await repo.fold(batch([writeDoc('docs/a.md')]));
    expect(worktree.writtenPaths).toEqual(['docs/a.md', 'docs/b.md']);
  });

  it('US-002 AC-9: a repeated write_doc for a path already held folds without an empty worktree update', async () => {
    const { client, worktree } = fakeClient({ nextSeq: 2, writtenPaths: ['docs/a.md'] });
    await expect(repoWith(client).fold(batch([writeDoc('docs/a.md')]))).resolves.toBeDefined();
    expect(client.threadWorktree.updateMany).not.toHaveBeenCalled();
    expect(worktree.writtenPaths).toEqual(['docs/a.md']);
  });

  it('US-002 AC-9: a write_doc line that is a duplicate in one batch still emits the thread live event', async () => {
    const { client, worktree } = fakeClient({ nextSeq: 2 });
    const result = await repoWith(client).fold(batch([writeDoc('docs/a.md'), writeDoc('docs/a.md')]));
    expect(worktree.writtenPaths).toEqual(['docs/a.md']);
    expect(result.events.filter((event) => event.type === 'thread')).toHaveLength(1);
  });

  it('US-002 AC-10: a write_doc line beyond 200 distinct paths does not add its path', async () => {
    const full = Array.from({ length: 200 }, (_, i) => `d${i}.md`);
    const { client, worktree } = fakeClient({ nextSeq: 2, writtenPaths: full });
    await repoWith(client).fold(batch([writeDoc('overflow.md')]));
    expect(worktree.writtenPaths).toHaveLength(200);
    expect(worktree.writtenPaths).not.toContain('overflow.md');
  });

  it('US-002 AC-11: a published line sets publishedSha, specPublished, empties writtenPaths and records lastWrite', async () => {
    const { client, worktree } = fakeClient({ nextSeq: 2, writtenPaths: ['docs/a.md'] });
    await repoWith(client).fold(batch([published({ at: '2026-10-15T00:00:00.000Z' })]));
    expect(worktree).toMatchObject({
      publishedSha: 'a'.repeat(40),
      specPublished: true,
      writtenPaths: [],
      lastWrite: { kind: 'published', jobId: 'J', at: '2026-10-15T00:00:00.000Z', sha: 'a'.repeat(40), paths: ['docs/a.md'], ignored: [] },
    });
  });

  it('US-016: a published PR failure detail survives the ingest fold in the stored lastWrite wire shape', async () => {
    const { client, worktree } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([published({
      pr: { error: 'pr_failed', detail: 'forge returned https://example.test/failure' },
    })]));
    expect(worktree.lastWrite).toMatchObject({
      kind: 'published',
      pr: { error: 'pr_failed', detail: 'forge returned https://example.test/failure' },
    });
    expect(client.threadWorktree.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        lastWrite: expect.objectContaining({
          kind: 'published',
          pr: { error: 'pr_failed', detail: 'forge returned https://example.test/failure' },
        }),
      }),
    }));
  });

  it('US-002 AC-11: a published line without at stamps lastWrite.at with the fold clock', async () => {
    const { client, worktree } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([published()]));
    expect((worktree.lastWrite as { at: string }).at).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse((worktree.lastWrite as { at: string }).at))).toBe(false);
  });

  it('US-002 AC-12: a publish_failed line sets lastWrite to publish_failed with the reason and the line at', async () => {
    const { client, worktree } = fakeClient({ nextSeq: 2, writtenPaths: ['docs/a.md'] });
    await repoWith(client).fold(batch([{ type: 'publish_failed', at: '2026-10-15T02:00:00.000Z', reason: 'branch_moved' }]));
    expect(worktree.lastWrite).toEqual({ kind: 'publish_failed', jobId: 'J', at: '2026-10-15T02:00:00.000Z', reason: 'branch_moved' });
    expect(worktree.writtenPaths).toEqual(['docs/a.md']);
  });

  it('US-016: a discarded line empties writtenPaths, records the tip and clears the worktree stale flag', async () => {
    const tip = 'd'.repeat(40);
    const { client, worktree } = fakeClient({ nextSeq: 2, writtenPaths: ['docs/a.md'] });
    worktree.stale = true;
    await repoWith(client).fold(batch([{ type: 'discarded', tipSha: tip }]));
    expect(worktree.writtenPaths).toEqual([]);
    expect(worktree.lastWrite).toMatchObject({ kind: 'discarded', sha: tip });
    expect(worktree.stale).toBe(false);
  });

  it('US-002 AC-13: discard_failed sets lastWrite to discard_failed and leaves writtenPaths', async () => {
    const { client, worktree } = fakeClient({ nextSeq: 2, writtenPaths: ['docs/a.md'] });
    worktree.stale = true;
    await repoWith(client).fold(batch([{ type: 'discard_failed', reason: 'git_error' }]));
    expect(worktree.lastWrite).toMatchObject({ kind: 'discard_failed', reason: 'git_error', jobId: 'J' });
    expect(worktree.writtenPaths).toEqual(['docs/a.md']);
    expect(worktree.stale).toBe(true);
  });

  it('US-016: a legacy session_started stale true marks the only worktree stale and stores no stale on the session', async () => {
    const { client, thread, worktree } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([sessionStarted({ stale: true })]));
    expect(worktree.stale).toBe(true);
    expect(thread.session).toEqual({ jobId: 'J', state: 'live', resumed: false, contextReset: false, reason: null, at: '2026-10-14T00:00:00.000Z' });
  });

  it.each(['session_closed', 'session_failed'] as const)('%s leaves the worktree stale flag for a discard to clear', async (type) => {
    const { client, worktree } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([sessionStarted({ stale: true })]));
    await repo.fold(batch([{ type, reason: 'idle' }]));
    expect(worktree.stale).toBe(true);
    await repo.fold(batch([{ type: 'discarded', tipSha: 'd'.repeat(40) }]));
    expect(worktree.stale).toBe(false);
  });

  it('a close for another job does not inherit the old session stale flag', async () => {
    const { client, thread } = fakeClient({
      nextSeq: 2,
      session: { jobId: 'old-job', state: 'closed', resumed: false, contextReset: false, reason: 'idle', at: 'A', stale: true },
    });
    await repoWith(client).fold(batch([{ type: 'session_closed', reason: 'idle' }]));
    expect(thread.session).toMatchObject({ jobId: 'J', state: 'closed' });
    expect(thread.session).not.toHaveProperty('stale');
  });

  it('US-002 AC-14: a session_started line without stale stores a session with no stale key', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([sessionStarted()]));
    expect(thread.session).not.toHaveProperty('stale');
  });

  it('US-002 AC-15: a batch holding only a published line emits exactly one thread live event', async () => {
    const { client } = fakeClient({ nextSeq: 2 });
    const result = await repoWith(client).fold(batch([published()]));
    expect(result.events.filter((event) => event.type === 'thread')).toHaveLength(1);
  });

  it('US-002 AC-15: a batch holding two write-path lines still emits exactly one thread live event', async () => {
    const { client } = fakeClient({ nextSeq: 2 });
    const result = await repoWith(client).fold(batch([writeDoc('a.md'), writeDoc('b.md')]));
    expect(result.events.filter((event) => event.type === 'thread')).toHaveLength(1);
  });
});


it('US-001 AC-15: a WORKSPACE session on a runner without kodaTools records the tools notice', async () => {
  const { client, thread } = fakeClient({ kind: 'WORKSPACE', runnerId: 'r1', runner: { name: 'box', capabilities: {} } });
  await repoWith(client).fold(batch([sessionStarted()]));
  expect(thread.session).toEqual({
    jobId: 'J', state: 'live', resumed: false, contextReset: false, reason: null, at: '2026-10-14T00:00:00.000Z',
    kodaToolsUnavailableOn: 'box',
  });
  expect(client.chatThread.findUnique).toHaveBeenCalledWith({ where: { id: 'T' }, select: { kind: true } });
});

it('US-001 AC-15: a WORKSPACE session on a runner with kodaTools records no notice', async () => {
  const { client, thread } = fakeClient({ kind: 'WORKSPACE', runnerId: 'r1', runner: { name: 'box', capabilities: { kodaTools: true } } });
  await repoWith(client).fold(batch([sessionStarted()]));
  expect(thread.session).not.toHaveProperty('kodaToolsUnavailableOn');
  expect(thread.session).toMatchObject({ jobId: 'J', state: 'live' });
});

/**
 * Permissions P2 US-007: the whole fold body is bookkeeping — the transcript, its cost mirror rows and the session
 * fields — because the transcript *is* the domain row a runner's stream produces. The `turn_end` entry still counts:
 * bookkeeping drops writes only, never entries.
 */
describe('PrismaThreadIngestRepository.fold audit coverage (permissions P2 US-007)', () => {
  /** Records the bookkeeping reason current at each call of `fn`, then delegates to the stub's own implementation. */
  function watch<T extends (...args: never[]) => unknown>(fn: T, seen: Array<ReturnType<typeof currentBookkeepingReason>>): void {
    const impl = (fn as unknown as { getMockImplementation(): T }).getMockImplementation();
    (fn as unknown as { mockImplementation(f: T): void }).mockImplementation(((args: never) => {
      seen.push(currentBookkeepingReason());
      return impl(args);
    }) as T);
  }

  it('AC-2: a turn_start line creates its assistant message while currentBookkeepingReason() answers thread.transcript', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2 });
    const seen: Array<ReturnType<typeof currentBookkeepingReason>> = [];
    watch(client.chatMessage.create, seen);

    await repoWith(client).fold(batch([start('t1')]));

    expect(messages).toHaveLength(1);
    expect(seen).toEqual(['thread.transcript']);
  });

  it('AC-3: the ingest cursor upsert runs while currentBookkeepingReason() answers thread.transcript', async () => {
    const { client } = fakeClient({ nextSeq: 2 });
    const seen: Array<ReturnType<typeof currentBookkeepingReason>> = [];
    watch(client.threadIngestCursor.upsert, seen);

    await repoWith(client).fold(batch([start('t1')]));

    expect(client.threadIngestCursor.upsert).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(['thread.transcript']);
  });

  it('keeps the turn_end entry counted: the fold records it while its writes stay uncounted', async () => {
    const { client } = fakeClient({ nextSeq: 2 });
    const audit = { record: vi.fn(async () => { noteAuditEntry(); }) };

    const entries = await openAuditScope('system:thread', async (scope) => {
      await repoWith(client, audit).fold(batch([start('t1'), end()]));
      return scope.entries;
    });

    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(entries).toBe(1);
  });

  it('leaves no reason current once the fold has resolved', async () => {
    const { client } = fakeClient({ nextSeq: 2 });

    await repoWith(client).fold(batch([start('t1')]));

    expect(currentBookkeepingReason()).toBeUndefined();
  });
});

const approval = (over: Partial<Extract<ThreadLine, { type: 'approval_requested' }>> = {}): ThreadLine => ({
  type: 'approval_requested', requestId: 'r1', tool: 'bash', summary: 'Run the test suite',
  command: 'bun run test', reason: 'reads the worktree', expiresAt: '2026-11-24T01:00:00.000Z', unsandboxed: true, answerable: true, ...over,
});

describe('PrismaThreadIngestRepository.fold pending approvals (thread-agents-modes US-007)', () => {
  it('US-007 AC-5: appends an answerable request with no callId to the thread pendingApprovals', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([approval()]));
    expect(thread.pendingApprovals).toEqual([{
      requestId: 'r1', tool: 'bash', summary: 'Run the test suite', command: 'bun run test',
      reason: 'reads the worktree', expiresAt: '2026-11-24T01:00:00.000Z', unsandboxed: true,
    }]);
  });

  it('US-007 AC-5: publishes a thread live event for the appended approval', async () => {
    const { client } = fakeClient({ nextSeq: 2 });
    const result = await repoWith(client).fold(batch([approval()]));
    expect(result.events.map((event) => event.type)).toEqual(['thread']);
  });

  it('US-007 AC-6: an answerable false request leaves pendingApprovals unchanged', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([approval()]));
    await repo.fold(batch([approval({ requestId: 'r2', answerable: false })]));
    expect(thread.pendingApprovals).toEqual([expect.objectContaining({ requestId: 'r1' })]);
  });

  it('US-007 AC-7: a request without a summary leaves pendingApprovals unchanged', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2 });
    await repoWith(client).fold(batch([approval({ summary: undefined })]));
    expect(thread.pendingApprovals).toBeNull();
  });

  it('US-007 AC-8: the matching approval_resolved removes that request and keeps the others', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([approval({ requestId: 'r1' }), approval({ requestId: 'r2' })]));
    await repo.fold(batch([{ type: 'approval_resolved', requestId: 'r1', decidedBy: 'user' }]));
    expect(thread.pendingApprovals).toEqual([expect.objectContaining({ requestId: 'r2' })]);
  });

  it('US-007 AC-9: session_closed clears pendingApprovals', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([approval()]));
    await repo.fold(batch([{ type: 'session_closed', reason: 'idle' }]));
    expect(thread.pendingApprovals).toBe(Prisma.DbNull);
  });

  it('US-007 AC-9: session_failed clears pendingApprovals too', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([approval()]));
    await repo.fold(batch([{ type: 'session_failed', reason: 'model_unknown' }]));
    expect(thread.pendingApprovals).toBe(Prisma.DbNull);
  });

  it('US-007 AC-11: a 21st pending request is dropped, keeping the oldest twenty', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2 });
    const lines = Array.from({ length: 21 }, (_, i) => approval({ requestId: `r${i + 1}` }));
    await repoWith(client).fold(batch(lines));
    expect(thread.pendingApprovals).toHaveLength(20);
    expect((thread.pendingApprovals as Array<{ requestId: string }>).map((row) => row.requestId)).toEqual(
      Array.from({ length: 20 }, (_, i) => `r${i + 1}`),
    );
  });

  it('US-007: folds the pending list independently of the tool-summary fold', async () => {
    const { client, messages, thread } = fakeClient({ nextSeq: 2 });
    const repo = repoWith(client);
    await repo.fold(batch([start('t1'), tool('c1')]));
    const linked = await repo.fold(batch([approval({ requestId: 'r1', callId: 'c1' })]));
    expect(thread.pendingApprovals).toEqual([expect.objectContaining({ requestId: 'r1' })]);
    expect(messages[0]?.toolSummary).toEqual([expect.objectContaining({ callId: 'c1', requestId: 'r1' })]);
    expect(linked.events.filter((event) => event.type === 'message')).toHaveLength(1);
  });
});

describe('PrismaThreadIngestRepository.fold pending approvals of a stale attempt (US-007 F1)', () => {
  it('US-007 F1: a terminated job appends nothing to the pending list', async () => {
    const { client, thread } = fakeClient({ nextSeq: 2, jobState: 'CRASHED' });
    await repoWith(client).fold(batch([approval({ requestId: 'r1' })]));
    expect(thread.pendingApprovals).toBeNull();
  });

  it('US-007 F1: catch-up after a crash leaves the cleared list cleared', async () => {
    // onJobEnded cleared the list when the job crashed; the un-folded request line of that attempt must not restore it.
    const { client, thread } = fakeClient({ nextSeq: 2, jobState: 'CRASHED', pendingApprovals: Prisma.DbNull });
    await repoWith(client).fold(batch([start('t1'), approval({ requestId: 'r1' })]));
    expect(thread.pendingApprovals).toBe(Prisma.DbNull);
  });

  it('US-007 F1: a mismatched lease epoch leaves another attempt pending list alone', async () => {
    // The job was requeued under epoch 2; this batch is the epoch-1 attempt replaying its un-folded request.
    const live = [{ requestId: 'r-live', tool: 'bash', summary: 'Run', expiresAt: '2026-11-24T01:00:00.000Z' }];
    const { client, thread } = fakeClient({ nextSeq: 2, leaseEpoch: 2, pendingApprovals: live });
    await repoWith(client).fold(batch([approval({ requestId: 'r-dead' })]));
    expect(thread.pendingApprovals).toEqual(live);
  });

  it('US-007 F1: a stale approval_resolved does not remove a newer session request', async () => {
    const live = [{ requestId: 'r1', tool: 'bash', summary: 'Run', expiresAt: '2026-11-24T01:00:00.000Z' }];
    const { client, thread } = fakeClient({ nextSeq: 2, jobState: 'COMPLETED', pendingApprovals: live });
    await repoWith(client).fold(batch([{ type: 'approval_resolved', requestId: 'r1', decidedBy: 'user' }]));
    expect(thread.pendingApprovals).toEqual(live);
  });

  it('US-007 F1: a stale attempt still folds its transcript and advances the cursor', async () => {
    const { client, messages } = fakeClient({ nextSeq: 2, jobState: 'CRASHED' });
    await repoWith(client).fold(batch([start('t1'), delta('Hi'), approval({ requestId: 'r1' })], { endOffset: 250 }));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ role: 'assistant', content: 'Hi' });
    expect(client.threadIngestCursor.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ offset: 250n }),
    }));
  });
});

/**
 * thread-steer US-003: the runner's verdict on a steer, the batch a consumed input carries, and the waiting check the
 * ingest emits once its transaction committed. Folding is a replay-safe read-modify-write: a message no longer
 * `steering` (already steered, waiting, errored) takes no verdict, so a boot catch-up never rewinds one.
 */
describe('PrismaThreadIngestRepository steer results and the waiting check (thread-steer US-003)', () => {
  const steer = (messageId: string, applied: boolean): ThreadLine => ({ type: 'steer_result', messageId, applied });
  const consumed = (messageId: string): ThreadLine => ({ type: 'input_consumed', messageId });

  const messageRow = (over: Partial<Msg> & { id: string; threadId: string }): Msg => ({
    seq: 1, jobId: null, turnId: null, role: 'user', content: 'hi', status: 'pending', errorReason: null,
    streamRound: null, streamRoundStart: null, ...over,
  });

  it('AC-1: applied true sets its steering message steered and emits its message event', async () => {
    const { client, messages } = fakeClient({ messages: [messageRow({ id: 'm1', threadId: 'T', status: 'steering' })] });

    const result = await repoWith(client).fold(batch([steer('m1', true)]));

    expect(messages[0]?.status).toBe('steered');
    expect(result.events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'message', messageId: 'm1' })]));
  });

  it('AC-2: applied false sets its steering message waiting', async () => {
    const { client, messages } = fakeClient({ messages: [messageRow({ id: 'm1', threadId: 'T', status: 'steering' })] });

    await repoWith(client).fold(batch([steer('m1', false)]));

    expect(messages[0]?.status).toBe('waiting');
  });

  it('AC-6: a late applied true sets its waiting message steered (STEER-BUG-6)', async () => {
    const { client, messages } = fakeClient({ messages: [messageRow({ id: 'm1', threadId: 'T', status: 'waiting' })] });

    const result = await repoWith(client).fold(batch([steer('m1', true)]));

    expect(messages[0]?.status).toBe('steered');
    expect(result.events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'message', messageId: 'm1' })]));
  });

  it("AC-4: a steer_result naming another thread's message changes no message", async () => {
    const { client, messages } = fakeClient({ messages: [messageRow({ id: 'm1', threadId: 'OTHER', status: 'steering' })] });

    const result = await repoWith(client).fold(batch([steer('m1', true)]));

    expect(messages[0]?.status).toBe('steering');
    expect(result.events).toEqual([]);
  });

  it('AC-7: a batch that folded a turn_end emits one THREAD_WAITING_CHECK, after the commit', async () => {
    const { client } = fakeClient({ messages: [messageRow({ id: 'a1', threadId: 'T', role: 'assistant', turnId: 't1', status: 'streaming' })] });
    const emitter = new EventEmitter2();
    let committed = false;
    const received: unknown[] = [];
    emitter.on(THREAD_WAITING_CHECK, (event) => { expect(committed).toBe(true); received.push(event); });

    await repoWith(client, undefined, emitter, () => { committed = true; }).fold(batch([start('t1'), end()]));

    expect(received).toEqual([{ threadId: 'T' }]);
  });

  it('AC-7: two turn_end lines of one batch still answer one check', async () => {
    const { client } = fakeClient({ messages: [
      messageRow({ id: 'a1', threadId: 'T', role: 'assistant', turnId: 't1', status: 'streaming' }),
      messageRow({ id: 'a2', threadId: 'T', role: 'assistant', turnId: 't2', status: 'streaming' }),
    ] });
    const emitter = new EventEmitter2();
    const listener = vi.fn();
    emitter.on(THREAD_WAITING_CHECK, listener);

    await repoWith(client, undefined, emitter).fold(batch([start('t1'), end(), start('t2'), end({ turnId: 't2' })]));

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({ threadId: 'T' });
  });

  it('AC-8: a batch whose steer_result left a message waiting emits the check', async () => {
    const { client } = fakeClient({ messages: [messageRow({ id: 'm1', threadId: 'T', status: 'steering' })] });
    const emitter = new EventEmitter2();
    const listener = vi.fn();
    emitter.on(THREAD_WAITING_CHECK, listener);

    await repoWith(client, undefined, emitter).fold(batch([steer('m1', false)]));

    expect(listener).toHaveBeenCalledWith({ threadId: 'T' });
  });

  /**
   * branch fix B3: a turn the person stopped before it was sent sends nothing and writes no `turn_end`, so a follow-up
   * queued behind it had nothing to start it but the minute-scale sweep. Its `turn_stopped` line is that ending: it
   * carries no message change, and it asks for the waiting check the same way a finished turn does.
   */
  it('B3: a batch that folded a turn_stopped emits the check', async () => {
    const { client } = fakeClient({ messages: [messageRow({ id: 'm1', threadId: 'T', status: 'completed' })] });
    const emitter = new EventEmitter2();
    let committed = false;
    const received: unknown[] = [];
    emitter.on(THREAD_WAITING_CHECK, (event) => { expect(committed).toBe(true); received.push(event); });

    await repoWith(client, undefined, emitter, () => { committed = true; })
      .fold(batch([consumed('m1'), { type: 'turn_stopped', messageId: 'm1' }]));

    expect(received).toEqual([{ threadId: 'T' }]);
  });

  it('B3: a turn_stopped line of a batch that also closed the session emits no check', async () => {
    // The session is over, so the start is the job's terminal transition's to ask for — the same rule a `turn_end`
    // in a closing batch follows.
    const { client } = fakeClient({ messages: [messageRow({ id: 'm1', threadId: 'T', status: 'completed' })] });
    const emitter = new EventEmitter2();
    const listener = vi.fn();
    emitter.on(THREAD_WAITING_CHECK, listener);

    await repoWith(client, undefined, emitter).fold(batch([
      consumed('m1'), { type: 'turn_stopped', messageId: 'm1' }, { type: 'session_closed', reason: 'closed' },
    ]));

    expect(listener).not.toHaveBeenCalled();
  });

  it('AC-9: text deltas alone emit no check', async () => {
    const { client } = fakeClient();
    const emitter = new EventEmitter2();
    const listener = vi.fn();
    emitter.on(THREAD_WAITING_CHECK, listener);

    await repoWith(client, undefined, emitter).fold(batch([start('t1'), delta('hello')]));

    expect(listener).not.toHaveBeenCalled();
  });

  /**
   * STEER-PERF-1: the check is fired, never awaited. The listener starts a whole turn — its own transactions, placement
   * and runner wake — so a fold that waited for it held the ingest worker (and the runner's bundle upload) on work that
   * belongs to the next loop turn.
   */
  it('AC-12: the fold returns before a waiting-check handler settles', async () => {
    const { client } = fakeClient({ messages: [messageRow({ id: 'a1', threadId: 'T', role: 'assistant', turnId: 't1', status: 'streaming' })] });
    const emitter = new EventEmitter2();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = false;
    let settled = false;
    emitter.on(THREAD_WAITING_CHECK, async () => {
      entered = true;
      await gate;
      settled = true;
    });

    const result = await repoWith(client, undefined, emitter).fold(batch([start('t1'), end()]));

    // The fold finished with the handler still inside its own work.
    expect(result.events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'thread', threadId: 'T' })]));
    expect(entered).toBe(true);
    expect(settled).toBe(false);

    // The control: the emission really was fired, so the assertion above is not a check nobody made.
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(true);
  });

  it('AC-13: a rejecting waiting-check handler is logged and does not reject the fold', async () => {
    const { client, messages } = fakeClient({ messages: [messageRow({ id: 'a1', threadId: 'T', role: 'assistant', turnId: 't1', status: 'streaming' })] });
    const emitter = new EventEmitter2();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let threw = false;
    emitter.on(THREAD_WAITING_CHECK, async () => {
      await gate;
      threw = true;
      throw new Error('waiting check exploded');
    });
    const log = vi.spyOn(Logger.prototype, 'error');
    log.mockClear();

    const result = await repoWith(client, undefined, emitter).fold(batch([start('t1'), end()]));

    // The fold's own work committed: the turn ended and the cursor advanced.
    expect(messages[0]?.status).toBe('complete');
    expect(result.events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'thread', threadId: 'T' })]));
    expect(client.threadIngestCursor.upsert).toHaveBeenCalled();
    // Nothing awaited the handler, so its rejection cannot have happened yet — and cannot have reached the fold.
    expect(threw).toBe(false);
    expect(log).not.toHaveBeenCalled();
    // The rejection is logged where it happens, by the fire-and-forget emission's own catch.
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(threw).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('waiting check exploded'));
  });

  it('a closing line alone emits no check: the job still runs, and its own terminal transition asks for one', async () => {
    const { client } = fakeClient({ nextSeq: 2 });
    const emitter = new EventEmitter2();
    const listener = vi.fn();
    emitter.on(THREAD_WAITING_CHECK, listener);

    await repoWith(client, undefined, emitter).fold(batch([{ type: 'session_closed', reason: 'idle' }]));

    expect(listener).not.toHaveBeenCalled();
  });

  /**
   * branch fix B1: a runner writes `turn_end` and then its closing line, so the batch that finished the last turn is
   * often the batch that closed the session. The check belongs to the job's terminal transition then — a start from
   * here would hand the waiting batch to a session that is already gone.
   */
  it.each(['session_closed', 'session_failed'] as const)('B1: a turn_end followed by %s in one batch emits no check', async (type) => {
    const { client } = fakeClient({ messages: [messageRow({ id: 'a1', threadId: 'T', role: 'assistant', turnId: 't1', status: 'streaming' })] });
    const emitter = new EventEmitter2();
    const listener = vi.fn();
    emitter.on(THREAD_WAITING_CHECK, listener);

    await repoWith(client, undefined, emitter).fold(batch([start('t1'), end(), { type, reason: 'idle' }]));

    expect(listener).not.toHaveBeenCalled();
  });

  it.each(['session_closed', 'session_failed'] as const)('B1: an unapplied steer followed by %s in one batch emits no check', async (type) => {
    const { client, messages } = fakeClient({ messages: [messageRow({ id: 'm1', threadId: 'T', status: 'steering' })] });
    const emitter = new EventEmitter2();
    const listener = vi.fn();
    emitter.on(THREAD_WAITING_CHECK, listener);

    await repoWith(client, undefined, emitter).fold(batch([steer('m1', false), { type, reason: 'idle' }]));

    // The message still waits — the folded verdict is not lost, only the check is the job end's to ask for.
    expect(messages[0]?.status).toBe('waiting');
    expect(listener).not.toHaveBeenCalled();
  });

  it('B1: a closing line of an older job leaves a current turn_end\'s check alone', async () => {
    // #265: a replayed close that belongs to another job never touches this one's live session, so the batch is not
    // closing the session the waiting messages would be dispatched to.
    const { client } = fakeClient({
      messages: [messageRow({ id: 'a1', threadId: 'T', role: 'assistant', turnId: 't1', status: 'streaming' })],
      session: { jobId: 'OLDER', state: 'live', resumed: false, contextReset: false, reason: null, at: '2026-12-05T00:00:00.000Z' },
      jobState: 'COMPLETED',
    });
    const emitter = new EventEmitter2();
    const listener = vi.fn();
    emitter.on(THREAD_WAITING_CHECK, listener);

    await repoWith(client, undefined, emitter).fold(batch([start('t1'), end(), { type: 'session_closed', reason: 'idle' }]));

    expect(listener).toHaveBeenCalledWith({ threadId: 'T' });
  });

  it('AC-13: input_consumed completes the lead and every pending message joined to it', async () => {
    const { client, messages } = fakeClient({ messages: [
      messageRow({ id: 'm1', threadId: 'T', status: 'pending', content: 'lead' }),
      messageRow({ id: 'm2', threadId: 'T', status: 'pending', content: 'joined', batchLeadId: 'm1' }),
      messageRow({ id: 'm3', threadId: 'T', status: 'pending', content: 'other' }),
    ] });

    const result = await repoWith(client).fold(batch([consumed('m1')]));

    expect(messages.map((m) => m.status)).toEqual(['complete', 'complete', 'pending']);
    expect(result.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'message', messageId: 'm1' }),
      expect.objectContaining({ type: 'message', messageId: 'm2' }),
    ]));
  });
});

/**
 * thread-mcp-composer US-006 (branch fix M2): the expansion notes a batch carries fold in one pass. Folding a line at a
 * time took a read to judge the message and a write to store the notes — two round trips per note; the judgement now
 * rides in the write's own filter (`id`, `threadId`, `role`), so a batch costs one write per distinct message and no
 * read at all. The guards themselves do not move: a foreign message, an assistant message and an unknown id are still
 * skipped without a write, and a later line still replaces an earlier one.
 */
describe('PrismaThreadIngestRepository expansion notes in one pass (branch fix M2)', () => {
  const row = (id: string, role: string, threadId = 'T'): Msg => ({
    id, threadId, seq: 1, jobId: null, turnId: null, role, content: 'hi', status: 'complete', errorReason: null,
    streamRound: null, streamRoundStart: null,
  });
  const note = (messageId: string, noteText = '12 lines'): ThreadLine => ({
    type: 'input_expanded', at: '2026-10-01T00:00:00.000Z', messageId, mentions: [{ ref: 'docs://intro', status: 'attached', note: noteText }],
  });
  const notes = (noteText: string) => ({ mentions: [{ ref: 'docs://intro', status: 'attached', note: noteText }] });
  const expansionOf = (messages: Msg[], id: string): unknown =>
    (messages.find((m) => m.id === id) as unknown as { inputExpansion?: unknown } | undefined)?.inputExpansion;
  const messageEvents = (events: Awaited<ReturnType<ReturnType<typeof repoWith>['fold']>>['events']): string[] =>
    events.flatMap((event) => (event.type === 'message' ? [event.messageId] : []));

  it('M2: two notes of one batch take one write each and no lookup', async () => {
    const { client, messages } = fakeClient({ messages: [row('u1', 'user'), row('u2', 'user')] });

    const result = await repoWith(client).fold(batch([note('u1'), note('u2')]));

    // No read decides ownership: the write's own filter does, so the fold costs one statement per distinct message.
    expect(client.chatMessage.findUnique).not.toHaveBeenCalled();
    expect(client.chatMessage.update).not.toHaveBeenCalled();
    expect(client.chatMessage.updateMany).toHaveBeenCalledTimes(2);
    expect(client.chatMessage.updateMany.mock.calls.map(([args]) => (args as { where: unknown }).where)).toEqual([
      { id: 'u1', threadId: 'T', role: 'user' },
      { id: 'u2', threadId: 'T', role: 'user' },
    ]);
    expect(expansionOf(messages, 'u1')).toEqual(notes('12 lines'));
    expect(expansionOf(messages, 'u2')).toEqual(notes('12 lines'));
    expect(messageEvents(result.events)).toEqual(['u1', 'u2']);
  });

  it('M2: a foreign, an assistant and an unknown message are skipped without a write or an event', async () => {
    const { client, messages } = fakeClient({ messages: [
      row('own', 'user'), row('assistant', 'assistant'), row('foreign', 'user', 'OTHER'),
    ] });

    const result = await repoWith(client).fold(batch([note('assistant'), note('foreign'), note('missing'), note('own')]));

    expect(expansionOf(messages, 'own')).toEqual(notes('12 lines'));
    expect(expansionOf(messages, 'assistant')).toBeUndefined();
    expect(expansionOf(messages, 'foreign')).toBeUndefined();
    // Four lines, one message written: the three skipped ones wrote nothing and announced nothing.
    expect(messageEvents(result.events)).toEqual(['own']);
  });

  it('M2: a later note for the same message replaces the earlier one in a single write', async () => {
    const { client, messages } = fakeClient({ messages: [row('u1', 'user')] });

    await repoWith(client).fold(batch([note('u1', 'first'), note('u1', 'second')]));

    expect(expansionOf(messages, 'u1')).toEqual(notes('second'));
    expect(client.chatMessage.updateMany).toHaveBeenCalledTimes(1);
  });
});

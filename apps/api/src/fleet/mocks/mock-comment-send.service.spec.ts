import { createHash } from 'node:crypto';
import { ForbiddenAppException } from '@nathapp/nestjs-common';
import type { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import type { ApprovalRequestRecord } from '../../approvals/domain/approval.domain';
import type { AuditRecorder, AuditRecordInput, AuditEntriesOf } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import type { ThreadEventBus } from '../../live/thread-event-bus';
import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { MockCommentSendService } from './mock-comment-send.service';
import type { MockCommentsService, UnsentCommentView } from './mock-comments.service';
import type { CommentRead } from './mock-comment.repository';
import type { MockReadService } from './mock-read.service';

const PROJECT = { kind: 'project', projectId: 'project-1', slug: 'web' } as const;
const MOCK_ID = 'mock-1';

type SentInput = { id: string; message: { text: string; clientMessageId: string } };

const comment = (n: number): UnsentCommentView => ({
  id: `comment-${String(n).padStart(2, '0')}`, mockId: MOCK_ID, version: 1, parentId: null,
  author: n % 2 ? { type: 'USER', id: 'user-kl' } : { type: 'AGENT', id: 'agent-gone' },
  body: `change number ${n}`, anchor: null, resolvedAt: null, resolvedBy: null, sentAt: null,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)), editedAt: null, deleted: false, replies: [], sendSeq: 0, pendingSend: false,
});

/** The service over in-memory collaborators; the gate deduplicates on `clientMessageId` as the thread does. */
function world(count = 2) {
  const state = {
    open: Array.from({ length: count }, (_, i) => comment(i + 1)) as readonly UnsentCommentView[],
    mock: { id: MOCK_ID, threadId: 'thread-1', title: 'Inbox row', status: 'ACTIVE', threadArchived: false },
    marked: [] as { ids: string[]; messageId: string }[],
    messages: new Map<string, { id: string; text: string; status: string }>(),
    audits: [] as AuditRecordInput[],
    events: [] as { type: string; threadId: string }[],
  };
  /** As the repository's marks: only the rows whose `sendSeq` is still the one the send read. */
  const unchanged = (read: readonly CommentRead[]) => state.open
    .filter((row) => read.some(({ id, sendSeq }) => id === row.id && sendSeq === row.sendSeq))
    .map((row) => row.id);
  const comments = {
    openUnsent: vi.fn(async (_s: unknown, _m: string, limit: number, by?: { type: string; id: string }) =>
      state.open.filter(({ author }) => !by || (author.type === by.type && author.id === by.id)).slice(0, limit)),
    markSent: vi.fn(async (read: readonly CommentRead[], messageId: string) => {
      const marking = unchanged(read);
      if (marking.length > 0) state.marked = [...state.marked, { ids: marking, messageId }];
      state.open = state.open.filter((row) => !marking.includes(row.id));
      // As the repository counts: the composed comments marked with this message, by this call or before it.
      return state.marked.filter((entry) => entry.messageId === messageId)
        .flatMap((entry) => entry.ids).filter((id) => read.some((row) => row.id === id)).length;
    }),
    countChanged: vi.fn(async (read: readonly CommentRead[]) =>
      state.open.filter((row) => read.some(({ id, sendSeq }) => id === row.id && sendSeq !== row.sendSeq)).length),
    markPending: vi.fn(async (_read: readonly CommentRead[], _sendId: string) => undefined),
    principalNames: vi.fn(async () => new Map([['user-kl', 'KL']])),
  };
  const deliver = async (call: { input: unknown }) => {
    const { message } = call.input as SentInput;
    const known = state.messages.get(message.clientMessageId);
    const stored = known ?? { id: `message-${state.messages.size + 1}`, text: message.text, status: 'pending' };
    state.messages.set(message.clientMessageId, stored);
    return { status: 'executed', result: { message: stored, jobId: null, deduplicated: known !== undefined } };
  };
  const run = vi.fn(deliver);
  const threads = {
    threadGate: vi.fn(async () => ({ kind: 'PROJECT' as const, status: 'ACTIVE' })),
    messageStatus: vi.fn(async (id: string) => [...state.messages.values()].find((row) => row.id === id)?.status ?? null),
    messageIdOf: vi.fn(async (_threadId: string, clientMessageId: string) => state.messages.get(clientMessageId)?.id ?? null),
  } as unknown as ChatThreadRepository;
  const audit = {
    audited: async <T>(fn: () => Promise<T>, entriesOf: AuditEntriesOf<T>) => {
      const result = await fn();
      state.audits = [...state.audits, ...[entriesOf(result)].flat()];
      return result;
    },
  };
  const service = new MockCommentSendService(
    { get: vi.fn(async () => state.mock) } as unknown as MockReadService,
    comments as unknown as MockCommentsService,
    { run } as unknown as ApprovalRouteGate,
    audit as unknown as AuditRecorder,
    { publish: (event: { type: string; threadId: string }) => { state.events = [...state.events, event]; } } as unknown as ThreadEventBus,
    threads,
  );
  /** A second service over the same state: its lock does not serialize with the first one's. */
  const another = () => new MockCommentSendService(
    { get: vi.fn(async () => state.mock) } as unknown as MockReadService,
    comments as unknown as MockCommentsService,
    { run } as unknown as ApprovalRouteGate,
    audit as unknown as AuditRecorder,
    { publish: () => undefined } as unknown as ThreadEventBus,
    threads,
  );
  /** What a person's discard does: the row stays under its `clientMessageId`. */
  const setStatus = (messageId: string, status: string) => {
    state.messages = new Map(
      [...state.messages].map(([key, row]) => [key, row.id === messageId ? { ...row, status } : row]),
    );
  };
  /** What a person's edit or reply does to the row: it moves `sendSeq`, whatever state the comment is in. */
  const change = (id: string, over: (row: UnsentCommentView) => Partial<UnsentCommentView>) => {
    state.open = state.open.map((row) => (row.id === id ? { ...row, ...over(row), sendSeq: row.sendSeq + 1 } : row));
  };
  const edit = (id: string, body: string) => change(id, () => ({ body }));
  const reply = (id: string) => change(id, (row) => ({ replies: [...row.replies, comment(8)] }));
  return { service, state, comments, run, deliver, threads, another, setStatus, edit, reply };
}

type World = ReturnType<typeof world>;

/** A first send whose message reaches the thread while the comments stay unsent. */
const unmarkedSends: [string, (w: World) => Promise<void>][] = [
  ['the mark step failed', async ({ service, comments }) => {
    comments.markSent.mockRejectedValueOnce(new Error('database gone'));
    await expect(service.send(PROJECT, MOCK_ID)).rejects.toThrow('database gone');
  }],
  ['the send was held and approved later', async ({ service, run, deliver }) => {
    run.mockResolvedValueOnce({ status: 'pending', request: { id: 'approval-1' } } as never);
    await expect(service.send(PROJECT, MOCK_ID)).rejects.toBeInstanceOf(ApprovalPending);
    await deliver(run.mock.calls[0][0]);
  }],
];

const seqs = (first = 0, second = 0) => `comment-01:${first},comment-02:${second}`;
const idFor = (...parts: string[]) => `mock-send-${createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 32)}`;

describe('MockCommentSendService', () => {
  it('sends the oldest 50 open unsent top-level comments as one message and marks exactly those sent with the message id', async () => {
    const { service, state, comments, run } = world(52);
    const oldest = state.open.slice(0, 50).map((row) => row.id);

    expect(await service.send(PROJECT, MOCK_ID)).toEqual({ sent: 50, messageId: 'message-1', changed: 0 });

    expect(comments.openUnsent).toHaveBeenCalledWith(PROJECT, MOCK_ID, 50, undefined);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      key: 'thread.message.send', variant: 'rest:threads.message', projectId: PROJECT.projectId,
      input: expect.objectContaining({ slug: 'web', projectId: PROJECT.projectId, id: 'thread-1' }),
    }));
    const [{ text }] = [...state.messages.values()];
    expect(text).toContain('50 comments');
    expect(text).toContain('by "KL" (user:user-kl): change number 1');
    expect(text).toContain('by "Unknown" (agent:agent-gone): change number 2');
    expect(state.marked).toEqual([{ ids: oldest, messageId: 'message-1' }]);
    expect(state.open).toHaveLength(2);
  });

  const KL = { type: 'USER', id: 'user-kl' } as const;

  it.each([
    ['a person', KL, ['comment-01', 'comment-03']],
    ['an agent', { type: 'AGENT', id: 'agent-gone' } as const, ['comment-02']],
  ])("sends only %s's own comments with mine, and leaves the others unsent", async (_name, actor, ids) => {
    const { service, state } = world(3);

    expect(await service.send(PROJECT, MOCK_ID, { mine: true, actor })).toEqual({ sent: ids.length, messageId: 'message-1', changed: 0 });

    expect(state.marked).toEqual([{ ids, messageId: 'message-1' }]);
    expect(state.open.map((row) => row.id)).toEqual(['comment-01', 'comment-02', 'comment-03'].filter((id) => !ids.includes(id)));
  });

  it('sends everyone\'s comments when mine is false', async () => {
    const { service } = world();

    expect(await service.send(PROJECT, MOCK_ID, { mine: false, actor: KL })).toMatchObject({ sent: 2 });
  });

  it('answers nothing sent and no message with mine when the caller has no unsent comment', async () => {
    const { service, state, run } = world();

    expect(await service.send(PROJECT, MOCK_ID, { mine: true, actor: { type: 'USER', id: 'user-mei' } }))
      .toEqual({ sent: 0, messageId: null, changed: 0 });

    expect(run).not.toHaveBeenCalled();
    expect(state.audits).toEqual([]);
    expect(state.events).toEqual([]);
  });

  it('still answers 409 mocks.nothingToSend without mine when nothing is unsent', async () => {
    const { service } = world(0);

    await expect(service.send(PROJECT, MOCK_ID, { mine: false, actor: KL }))
      .rejects.toMatchObject({ prefix: 'mocks.nothingToSend' });
  });

  it('says how many replies each comment has', async () => {
    const w = world();
    w.state.open = w.state.open.map((row, index) => (index === 0 ? { ...row, replies: [comment(8), comment(9)] } : row));

    await w.service.send(PROJECT, MOCK_ID);

    const [[, { text }]] = [...w.state.messages];
    expect(text.match(/\(\d+ repl[^)]*\)/g)).toEqual(['(2 replies; read them with koda_list_mock_comments and commentId comment-01)']);
  });

  it('audits the send once with ids and a count only, and publishes one thread event', async () => {
    const { service, state } = world();

    await service.send(PROJECT, MOCK_ID);

    expect(state.audits).toEqual([{
      key: 'mock.comment', resourceType: 'mock', resourceId: MOCK_ID, projectId: PROJECT.projectId,
      summary: `sent 2 comments on mock ${MOCK_ID} as message message-1`,
    }]);
    expect(state.events).toEqual([expect.objectContaining({ type: 'thread', threadId: 'thread-1' })]);
  });

  it('uses a clientMessageId derived from the mock, the composed text and each comment\'s return count, so a repeated call is deduplicated by the thread and marks nothing twice', async () => {
    const { service, state, comments } = world();
    comments.markSent.mockRejectedValueOnce(new Error('database gone'));

    await expect(service.send(PROJECT, MOCK_ID)).rejects.toThrow('database gone');
    const repeated = await service.send(PROJECT, MOCK_ID);

    expect(repeated).toEqual({ sent: 2, messageId: 'message-1', changed: 0 });
    const [{ text }] = [...state.messages.values()];
    expect([...state.messages.keys()]).toEqual([idFor(MOCK_ID, text, seqs())]);
    expect([...state.messages.keys()][0]).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(state.marked).toHaveLength(1);
    await expect(service.send(PROJECT, MOCK_ID)).rejects.toMatchObject({ prefix: 'mocks.nothingToSend' });
  });

  it.each([
    ['the thread is archived', new ConflictAppException({}, 'threads.archived')],
    ["another principal's live session", new ConflictAppException({}, 'threads.sessionOtherPrincipal')],
    ['the caller may not send there', new ForbiddenAppException({}, 'permissions')],
  ])('marks nothing when the thread refuses the message (%s)', async (_name, refusal) => {
    const { service, state, run } = world();
    run.mockRejectedValueOnce(refusal);

    await expect(service.send(PROJECT, MOCK_ID)).rejects.toBe(refusal);

    expect(state.marked).toEqual([]);
    expect(state.audits).toEqual([]);
    expect(state.events).toEqual([]);
  });

  it('marks nothing and passes the pending answer through when the send is held for approval', async () => {
    const { service, state, run } = world();
    const request = { id: 'approval-1' } as ApprovalRequestRecord;
    run.mockResolvedValueOnce({ status: 'pending', request } as never);

    await expect(service.send(PROJECT, MOCK_ID)).rejects.toBeInstanceOf(ApprovalPending);

    expect(state.marked).toEqual([]);
    expect(state.audits).toEqual([]);
    expect(state.events).toEqual([]);
  });

  it('remembers a held send on exactly the comments it composed, under the id of that attempt', async () => {
    const w = world(52);
    w.run.mockResolvedValueOnce({ status: 'pending', request: { id: 'approval-1' } } as never);

    await expect(w.service.send(PROJECT, MOCK_ID)).rejects.toBeInstanceOf(ApprovalPending);

    const [[{ input }]] = w.run.mock.calls as unknown as [[{ input: SentInput }]];
    expect(w.comments.markPending.mock.calls).toEqual([[
      w.state.open.slice(0, 50).map(({ id, sendSeq }) => ({ id, sendSeq })), input.message.clientMessageId,
    ]]);
  });

  it('marks the comments sent when the request was approved before they were marked waiting', async () => {
    const w = world();
    w.run.mockImplementationOnce(async (call) => {
      await w.deliver(call);
      return { status: 'pending', request: { id: 'approval-1' } } as never;
    });
    await expect(w.service.send(PROJECT, MOCK_ID)).rejects.toBeInstanceOf(ApprovalPending);
    expect(w.state.marked).toEqual([{ ids: ['comment-01', 'comment-02'], messageId: 'message-1' }]);
    expect(w.state.events).toHaveLength(1);
  });

  it('still answers the held request when that mark fails', async () => {
    const w = world();
    w.run.mockImplementationOnce(async (call) => {
      await w.deliver(call);
      return { status: 'pending', request: { id: 'approval-1' } } as never;
    });
    w.comments.markSent.mockRejectedValueOnce(new Error('database gone'));
    await expect(w.service.send(PROJECT, MOCK_ID)).rejects.toBeInstanceOf(ApprovalPending);
    expect(w.state.events).toEqual([]);
  });

  it('remembers nothing for a send that was accepted or refused', async () => {
    const w = world();
    w.run.mockRejectedValueOnce(new ForbiddenAppException({}, 'permissions'));
    await expect(w.service.send(PROJECT, MOCK_ID)).rejects.toBeInstanceOf(ForbiddenAppException);

    await w.service.send(PROJECT, MOCK_ID);

    expect(w.comments.markPending).not.toHaveBeenCalled();
  });

  it('answers 409 mocks.nothingToSend when no open unsent comment exists', async () => {
    const { service, run } = world(0);

    await expect(service.send(PROJECT, MOCK_ID)).rejects.toMatchObject({ prefix: 'mocks.nothingToSend' });

    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ['mocks.archived', { status: 'ARCHIVED' }],
    ['threads.archived', { threadArchived: true }],
  ])('refuses with %s before reading or composing', async (prefix, over) => {
    const { service, state, comments, run } = world();
    state.mock = { ...state.mock, ...over };

    await expect(service.send(PROJECT, MOCK_ID)).rejects.toMatchObject({ prefix });

    expect(comments.openUnsent).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('sends the same text as a new message once a comment has returned to unsent', async () => {
    const w = world();
    await unmarkedSends[0][1](w);
    w.state.open = w.state.open.map((row) => (row.id === 'comment-02' ? { ...row, sendSeq: 1 } : row));

    expect(await w.service.send(PROJECT, MOCK_ID)).toEqual({ sent: 2, messageId: 'message-2', changed: 0 });

    const [[firstId, { text }], [secondId, second]] = [...w.state.messages];
    expect(second.text).toBe(text);
    expect([firstId, secondId]).toEqual([idFor(MOCK_ID, text, seqs()), idFor(MOCK_ID, text, seqs(0, 1))]);
  });

  it('lists the return counts in comment id order, whatever order the comments were composed in', async () => {
    const w = world();
    w.state.open = [...w.state.open].reverse();

    await w.service.send(PROJECT, MOCK_ID);

    const [[id, { text }]] = [...w.state.messages];
    expect(id).toBe(idFor(MOCK_ID, text, seqs()));
  });

  it.each(unmarkedSends)('sends an edited comment as a new message when %s', async (_name, firstSend) => {
    const w = world();
    await firstSend(w);
    w.edit('comment-01', 'the new wording');

    expect(await w.service.send(PROJECT, MOCK_ID)).toEqual({ sent: 2, messageId: 'message-2', changed: 0 });

    expect([...w.state.messages.values()][1].text).toContain('the new wording');
    expect(w.state.marked).toEqual([{ ids: ['comment-01', 'comment-02'], messageId: 'message-2' }]);
  });

  it.each(
    unmarkedSends.flatMap(([name, firstSend]) => (['discarded', 'errored'] as const).map((status) => [status, name, firstSend] as const)),
  )('sends again under a second id when the message was %s and %s', async (status, _name, firstSend) => {
    const w = world();
    await firstSend(w);
    w.setStatus('message-1', status);

    expect(await w.service.send(PROJECT, MOCK_ID)).toEqual({ sent: 2, messageId: 'message-2', changed: 0 });

    const [[firstId, { text }], [secondId, second]] = [...w.state.messages];
    expect(firstId).toBe(idFor(MOCK_ID, text, seqs()));
    expect(secondId).toBe(idFor(MOCK_ID, text, seqs(), 'message-1'));
    expect(second.text).toBe(text);
    expect(w.state.marked).toEqual([{ ids: ['comment-01', 'comment-02'], messageId: 'message-2' }]);
  });

  /** Every message the thread answers with is dead, the first `dead` times. */
  const deadFor = (w: World, dead: number, status = 'discarded') => {
    let calls = 0;
    w.run.mockImplementation(async (call) => {
      const outcome = await w.deliver(call);
      calls += 1;
      if (calls > dead) return outcome;
      w.setStatus(outcome.result.message.id, status);
      return { ...outcome, result: { ...outcome.result, message: { ...outcome.result.message, status } } };
    });
  };

  it('succeeds with a fifth message after four discarded ones in a row', async () => {
    const w = world();
    deadFor(w, 4);

    expect(await w.service.send(PROJECT, MOCK_ID)).toEqual({ sent: 2, messageId: 'message-5', changed: 0 });

    expect(w.run).toHaveBeenCalledTimes(5);
    expect(w.state.marked).toEqual([{ ids: ['comment-01', 'comment-02'], messageId: 'message-5' }]);
  });

  it.each(['discarded', 'errored'])('answers 409 mocks.sendDiscarded and marks nothing after ten %s messages', async (status) => {
    const w = world();
    deadFor(w, 100, status);

    await expect(w.service.send(PROJECT, MOCK_ID)).rejects.toMatchObject({ prefix: 'mocks.sendDiscarded' });

    expect(w.run).toHaveBeenCalledTimes(10);
    expect(new Set(w.state.messages.keys()).size).toBe(10);
    expect(w.state.marked).toEqual([]);
    expect(w.state.audits).toEqual([]);
    expect(w.state.events).toEqual([]);
  });

  it('counts no change for a dead message, however its comments moved', async () => {
    const w = world();
    w.run.mockImplementationOnce(async (call) => {
      w.edit('comment-01', 'make it green');
      const outcome = await w.deliver(call);
      w.setStatus(outcome.result.message.id, 'errored');
      return outcome;
    });

    expect(await w.service.send(PROJECT, MOCK_ID)).toEqual({ sent: 0, messageId: 'message-1', changed: 0 });
  });

  it.each(['discarded', 'errored'])('marks nothing when the message is %s before the mark is written', async (status) => {
    const w = world();
    w.run.mockImplementationOnce(async (call) => {
      const outcome = await w.deliver(call);
      w.setStatus(outcome.result.message.id, status);
      return outcome;
    });

    expect(await w.service.send(PROJECT, MOCK_ID)).toEqual({ sent: 0, messageId: 'message-1', changed: 0 });

    expect(w.threads.threadGate).toHaveBeenCalledWith('thread-1', { lock: true });
    expect(w.comments.markSent).not.toHaveBeenCalled();
    expect(w.state.open).toHaveLength(2);
  });

  it('writes no audit entry and publishes no event when the send ends up marking nothing', async () => {
    const w = world();
    w.run.mockImplementationOnce(async (call) => {
      const outcome = await w.deliver(call);
      w.setStatus(outcome.result.message.id, 'errored');
      return outcome;
    });

    await expect(w.service.send(PROJECT, MOCK_ID)).resolves.toEqual({ sent: 0, messageId: 'message-1', changed: 0 });

    expect(w.state.audits).toEqual([]);
    expect(w.state.events).toEqual([]);
  });

  it('marks nothing when the resend after a discarded message is held for approval', async () => {
    const w = world();
    await unmarkedSends[0][1](w);
    w.setStatus('message-1', 'discarded');
    w.run.mockImplementationOnce(w.deliver).mockResolvedValueOnce({ status: 'pending', request: { id: 'approval-1' } } as never);

    await expect(w.service.send(PROJECT, MOCK_ID)).rejects.toBeInstanceOf(ApprovalPending);

    expect(w.state.marked).toEqual([]);
    expect(w.state.audits).toEqual([]);
  });

  it.each(['complete', 'waiting', 'steering', 'steered'])('marks a deduplicated message whose status is %s', async (status) => {
    const w = world();
    await unmarkedSends[0][1](w);
    w.setStatus('message-1', status);

    expect(await w.service.send(PROJECT, MOCK_ID)).toEqual({ sent: 2, messageId: 'message-1', changed: 0 });

    expect(w.run).toHaveBeenCalledTimes(2);
  });

  it('counts the comments its message already marked when a held send of the same text preceded it', async () => {
    const w = world();
    // The held send wrote no message. The direct one creates it, and the created-message hook marks the
    // waiting comments inside that transaction, before the direct mark runs.
    w.run.mockResolvedValueOnce({ status: 'pending', request: { id: 'approval-1' } } as never);
    await expect(w.service.send(PROJECT, MOCK_ID)).rejects.toBeInstanceOf(ApprovalPending);
    w.run.mockImplementationOnce(async (call) => {
      const outcome = await w.deliver(call);
      w.state.marked = [{ ids: w.state.open.map((row) => row.id), messageId: outcome.result.message.id }];
      w.state.open = [];
      return outcome;
    });

    expect(await w.service.send(PROJECT, MOCK_ID)).toEqual({ sent: 2, messageId: 'message-1', changed: 0 });

    expect(w.state.audits.map(({ summary }) => summary)).toEqual([`sent 2 comments on mock ${MOCK_ID} as message message-1`]);
  });

  it('marks once, and answers the same count, when two processes send the same comments', async () => {
    const { service, state, another } = world();

    const answers = await Promise.all([service.send(PROJECT, MOCK_ID), another().send(PROJECT, MOCK_ID)]);

    expect(answers.map(({ sent }) => sent)).toEqual([2, 2]);
    expect(state.marked).toEqual([{ ids: ['comment-01', 'comment-02'], messageId: 'message-1' }]);
    expect(state.audits.map(({ summary }) => summary).sort()).toEqual([
      `sent 2 comments on mock ${MOCK_ID} as message message-1`,
      `sent 2 comments on mock ${MOCK_ID} as message message-1`,
    ]);
  });

  const midSend: [string, (w: World) => void, string][] = [
    ['edited', (w) => w.edit('comment-01', 'make it green'), 'make it green'],
    ['replied to', (w) => w.reply('comment-01'), '(1 reply; read it with koda_list_mock_comments and commentId comment-01)'],
  ];

  it.each(midSend)('leaves a comment %s while its send is in flight unsent, and the next mine send carries it', async (_name, act, carried) => {
    const w = world(3);
    w.run.mockImplementationOnce(async (call) => {
      act(w);
      return w.deliver(call);
    });
    const mine = { mine: true, actor: { type: 'USER', id: 'user-kl' } } as const;

    expect(await w.service.send(PROJECT, MOCK_ID, mine)).toEqual({ sent: 1, messageId: 'message-1', changed: 1 });
    expect(w.state.marked).toEqual([{ ids: ['comment-03'], messageId: 'message-1' }]);
    expect(w.state.audits.map(({ summary }) => summary)).toEqual([`sent 1 comments on mock ${MOCK_ID} as message message-1`]);

    expect(await w.service.send(PROJECT, MOCK_ID, mine)).toEqual({ sent: 1, messageId: 'message-2', changed: 0 });
    expect([...w.state.messages.values()][1].text).toContain(carried);
  });

  it('answers nothing sent, with the message id, when every comment changed while in flight', async () => {
    const w = world(1);
    w.run.mockImplementationOnce(async (call) => {
      w.edit('comment-01', 'make it green');
      return w.deliver(call);
    });

    expect(await w.service.send(PROJECT, MOCK_ID)).toEqual({ sent: 0, messageId: 'message-1', changed: 1 });

    expect(w.state.audits).toEqual([]);
    expect(w.state.events).toEqual([]);
  });

  it('runs two concurrent sends of a mock one after the other, so a comment added between them is not sent twice', async () => {
    const { service, state, run, deliver } = world();
    let release = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    run
      .mockImplementationOnce(async (call) => {
        state.open = [...state.open, comment(3)];
        return deliver(call);
      })
      .mockImplementationOnce(async (call) => {
        await released;
        return deliver(call);
      });

    const first = service.send(PROJECT, MOCK_ID);
    const second = service.send(PROJECT, MOCK_ID);

    await expect(first).resolves.toEqual({ sent: 2, messageId: 'message-1', changed: 0 });
    expect(state.open.map((row) => row.id)).toEqual(['comment-03']);
    expect([...state.messages.values()][0].text).not.toContain('change number 3');
    release();
    await expect(second).resolves.toEqual({ sent: 1, messageId: 'message-2', changed: 0 });
    const { text } = [...state.messages.values()][1];
    expect(text).toContain('change number 3');
    expect(text).not.toContain('change number 1');
  });

  describe('through the workspace door', () => {
    const WORKSPACE = { kind: 'workspace', userId: 'user-kl' } as const;

    it('sends through the workspace thread\'s message route, and audits under the workspace key with no project', async () => {
      const { service, state, run } = world();

      expect(await service.send(WORKSPACE, MOCK_ID)).toEqual({ sent: 2, messageId: 'message-1', changed: 0 });

      expect(run).toHaveBeenCalledExactlyOnceWith({
        key: 'thread.workspace.message.send', variant: 'rest:workspace-threads.message', projectId: null,
        input: { id: 'thread-1', message: { text: expect.any(String), clientMessageId: expect.stringMatching(/^mock-send-/) } },
      });
      expect(state.audits).toEqual([expect.objectContaining({ key: 'mock.workspace.comment', projectId: null })]);
      expect(state.events).toEqual([expect.objectContaining({ type: 'thread', threadId: 'thread-1' })]);
    });

    it('records a held send on its comments and passes the hold on', async () => {
      const { service, comments, run } = world();
      run.mockResolvedValueOnce({ status: 'pending', request: { id: 'approval-1' } } as never);

      await expect(service.send(WORKSPACE, MOCK_ID)).rejects.toBeInstanceOf(ApprovalPending);
      expect(comments.markPending).toHaveBeenCalledExactlyOnceWith(expect.any(Array), expect.stringMatching(/^mock-send-/));
      expect(comments.markSent).not.toHaveBeenCalled();
    });
  });
});

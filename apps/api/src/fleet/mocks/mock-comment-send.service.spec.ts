import { createHash } from 'node:crypto';
import { ForbiddenAppException } from '@nathapp/nestjs-common';
import type { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import type { ApprovalRequestRecord } from '../../approvals/domain/approval.domain';
import type { AuditRecorder, AuditRecordInput, AuditEntriesOf } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import type { ThreadEventBus } from '../../live/thread-event-bus';
import { MockCommentSendService } from './mock-comment-send.service';
import type { MockCommentsService, CommentView } from './mock-comments.service';
import type { MockReadService } from './mock-read.service';

const PROJECT = { id: 'project-1', slug: 'web' };
const MOCK_ID = 'mock-1';

type SentInput = { id: string; message: { text: string; clientMessageId: string } };

const comment = (n: number): CommentView => ({
  id: `comment-${String(n).padStart(2, '0')}`, mockId: MOCK_ID, version: 1, parentId: null,
  author: n % 2 ? { type: 'USER', id: 'user-kl' } : { type: 'AGENT', id: 'agent-gone' },
  body: `change number ${n}`, anchor: null, resolvedAt: null, resolvedBy: null, sentAt: null,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)), editedAt: null, deleted: false, replies: [],
});

/** The service over in-memory collaborators; the gate deduplicates on `clientMessageId` as the thread does. */
function world(count = 2) {
  const state = {
    open: Array.from({ length: count }, (_, i) => comment(i + 1)) as readonly CommentView[],
    mock: { id: MOCK_ID, threadId: 'thread-1', title: 'Inbox row', status: 'ACTIVE', threadArchived: false },
    marked: [] as { ids: string[]; messageId: string }[],
    messages: new Map<string, { id: string; text: string }>(),
    audits: [] as AuditRecordInput[],
    events: [] as { type: string; threadId: string }[],
  };
  const comments = {
    openUnsent: vi.fn(async (_p: string, _m: string, limit: number) => state.open.slice(0, limit)),
    markSent: vi.fn(async (ids: string[], messageId: string) => {
      state.marked = [...state.marked, { ids, messageId }];
      state.open = state.open.filter((row) => !ids.includes(row.id));
    }),
    principalNames: vi.fn(async () => new Map([['user-kl', 'KL']])),
  };
  const run = vi.fn(async (call: { input: unknown }) => {
    const { message } = call.input as SentInput;
    const known = state.messages.get(message.clientMessageId);
    const stored = known ?? { id: `message-${state.messages.size + 1}`, text: message.text };
    state.messages.set(message.clientMessageId, stored);
    return { status: 'executed', result: { message: stored, jobId: null, deduplicated: known !== undefined } };
  });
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
  );
  return { service, state, comments, run };
}

const idFor = (ids: string[]) => `mock-send-${createHash('sha256').update([...ids].sort().join(',')).digest('hex').slice(0, 32)}`;

describe('MockCommentSendService', () => {
  it('sends the oldest 50 open unsent top-level comments as one message and marks exactly those sent with the message id', async () => {
    const { service, state, comments, run } = world(52);
    const oldest = state.open.slice(0, 50).map((row) => row.id);

    expect(await service.send(PROJECT, MOCK_ID)).toEqual({ sent: 50, messageId: 'message-1' });

    expect(comments.openUnsent).toHaveBeenCalledWith(PROJECT.id, MOCK_ID, 50);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      key: 'thread.message.send', variant: 'rest:threads.message', projectId: PROJECT.id,
      input: expect.objectContaining({ slug: 'web', projectId: PROJECT.id, id: 'thread-1' }),
    }));
    const [{ text }] = [...state.messages.values()];
    expect(text).toContain('50 comments');
    expect(text).toContain('by KL: change number 1');
    expect(text).toContain('by Unknown: change number 2');
    expect(state.marked).toEqual([{ ids: oldest, messageId: 'message-1' }]);
    expect(state.open).toHaveLength(2);
  });

  it('audits the send once with ids and a count only, and publishes one thread event', async () => {
    const { service, state } = world();

    await service.send(PROJECT, MOCK_ID);

    expect(state.audits).toEqual([{
      key: 'mock.comment', resourceType: 'mock', resourceId: MOCK_ID, projectId: PROJECT.id,
      summary: `sent 2 comments on mock ${MOCK_ID} as message message-1`,
    }]);
    expect(state.events).toEqual([expect.objectContaining({ type: 'thread', threadId: 'thread-1' })]);
  });

  it('uses a clientMessageId derived from the comment ids, so a repeated call is deduplicated by the thread and marks nothing twice', async () => {
    const { service, state, comments } = world();
    const rows = state.open;
    comments.markSent.mockRejectedValueOnce(new Error('database gone'));

    await expect(service.send(PROJECT, MOCK_ID)).rejects.toThrow('database gone');
    const repeated = await service.send(PROJECT, MOCK_ID);

    expect(repeated).toEqual({ sent: 2, messageId: 'message-1' });
    expect([...state.messages.keys()]).toEqual([idFor(rows.map((row) => row.id))]);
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

  it('runs two concurrent sends of a mock one after the other, so a comment added between them is not sent twice', async () => {
    const { service, state, run } = world();

    const first = service.send(PROJECT, MOCK_ID);
    const second = service.send(PROJECT, MOCK_ID);

    await expect(first).resolves.toEqual({ sent: 2, messageId: 'message-1' });
    await expect(second).rejects.toMatchObject({ prefix: 'mocks.nothingToSend' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(state.messages.size).toBe(1);
  });
});

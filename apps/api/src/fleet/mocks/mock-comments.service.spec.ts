import { ForbiddenAppException } from '@nathapp/nestjs-common';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import type { AuditRecorder } from '../../audit/audit-recorder.service';
import type { ThreadEventBus } from '../../live/thread-event-bus';
import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { MOCK_COMMENT_LIMITS } from './mock-comment-rules';
import type {
  CommentRead,
  MockCommentChanges,
  MockCommentRecord,
  MockCommentRepository,
  NewMockComment,
} from './mock-comment.repository';
import { MockCommentsService } from './mock-comments.service';
import { MockException } from './mock.exception';
import type { MockRecord, MockRepository } from './mock.repository';
import type { MocksService } from './mocks.service';
import { mockInScope, projectMockScope, type MockScope } from './mock-scope';

const KL = { type: 'USER', id: 'user-kl' } as const;
const MEI = { type: 'USER', id: 'user-mei' } as const;
const ANCHOR = { selector: 'body > div:nth-of-type(1)', text: 'Send', x: 0.5, y: 0.25, frameWidth: 800 };

/** A comment as it was at creation, which is how a send that read it then names it. */
const asRead = (...ids: string[]): CommentRead[] => ids.map((id) => ({ id, sendSeq: 0 }));
const unchanged = (read: readonly CommentRead[], row: MockCommentRecord) =>
  read.some(({ id, sendSeq }) => id === row.id && sendSeq === row.sendSeq);

/** The stored column the record leaves out: the message that carried the comment. */
type StoredComment = MockCommentRecord & { sentMessageId?: string | null };

/** In-memory comment rows; each insert gets a later `createdAt`, so "oldest first" is decidable. */
class FakeComments implements MockCommentRepository {
  rows: readonly StoredComment[] = [];
  private nextId = 0;

  constructor(private readonly projectOf: (mockId: string) => string) {}

  async create(row: NewMockComment) {
    this.nextId += 1;
    const created: MockCommentRecord = {
      ...row, id: `comment-${this.nextId}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, this.nextId)),
      resolvedAt: null, resolvedByType: null, resolvedById: null, sentAt: null, pendingSendId: null, lastActorType: null, lastActorId: null, editedAt: null, deletedAt: null,
      sendSeq: 0,
    };
    this.rows = [...this.rows, created];
    return created;
  }
  async update(commentId: string, changes: MockCommentChanges) {
    this.rows = this.rows.map((row) => (row.id === commentId ? { ...row, ...changes } : row));
    return this.rows.find((row) => row.id === commentId);
  }
  async findById(commentId: string) {
    return this.rows.find((row) => row.id === commentId) ?? null;
  }
  async findReplies(commentId: string) {
    return this.rows.filter((row) => row.parentId === commentId && row.deletedAt === null);
  }
  async listThreads(mockId: string) {
    return this.topLevel(mockId)
      .map((row) => this.withReplies(row))
      .filter((row) => row.deletedAt === null || row.replies.length > 0);
  }
  async findPrincipalNames() {
    return new Map<string, string>();
  }
  async countLive(mockId: string) {
    return this.rows.filter((row) => row.mockId === mockId && row.deletedAt === null).length;
  }
  async findOpen(projectId: string, mockIds: readonly string[]) {
    return mockIds
      .filter((mockId) => this.projectOf(mockId) === projectId)
      .flatMap((mockId) => this.open(mockId).map((row) => ({ mockId, sentAt: row.sentAt })));
  }
  async listOpenUnsent(mockId: string, limit: number, by?: { type: string; id: string }) {
    return this.open(mockId).filter((row) => row.sentAt === null)
      .filter((row) => !by || (row.authorType === by.type && row.authorId === by.id)
        || (row.lastActorType === by.type && row.lastActorId === by.id)).slice(0, limit).map((row) => this.withReplies(row));
  }
  async markSent(read: readonly CommentRead[], sentMessageId: string, sentAt: Date) {
    this.rows = this.rows.map((row) =>
      unchanged(read, row) && row.sentAt === null
        ? { ...row, sentAt, sentMessageId, pendingSendId: null }
        : row,
    );
    return this.rows.filter((row) => read.some(({ id }) => id === row.id) && row.sentMessageId === sentMessageId).length;
  }
  async markPending(read: readonly CommentRead[], pendingSendId: string) {
    this.rows = this.rows.map((row) =>
      unchanged(read, row) && row.sentAt === null ? { ...row, pendingSendId } : row,
    );
  }
  async countChanged(read: readonly CommentRead[]) {
    return this.rows.filter((row) => read.some(({ id, sendSeq }) => id === row.id && sendSeq !== row.sendSeq)).length;
  }
  async returnChanged(commentId: string) {
    this.rows = this.rows.map((row) =>
      row.id === commentId && row.parentId === null
        ? { ...row, sentAt: null, sentMessageId: null, pendingSendId: null, sendSeq: row.sendSeq + 1 }
        : row,
    );
  }
  async returnToUnsent(commentId: string) {
    this.rows = this.rows.map((row) =>
      row.id === commentId && row.parentId === null && (row.sentAt !== null || row.pendingSendId !== null)
        ? { ...row, sentAt: null, sentMessageId: null, pendingSendId: null, sendSeq: row.sendSeq + 1 }
        : row,
    );
  }
  async markDelivered(): Promise<number> {
    throw new Error('not used by MockCommentsService');
  }
  async unmarkForMessages(messageIds: readonly string[]) {
    const sent = (row: StoredComment) => row.sentMessageId != null && messageIds.includes(row.sentMessageId);
    const marked = this.rows.filter(sent).length;
    this.rows = this.rows.map((row) =>
      sent(row) ? { ...row, sentAt: null, sentMessageId: null, pendingSendId: null, sendSeq: row.sendSeq + 1 } : row,
    );
    return marked;
  }
  async findProtectedVersions(mockId: string) {
    return [...new Set(this.open(mockId).map((row) => row.version))];
  }

  private topLevel(mockId: string) {
    return this.rows.filter((row) => row.mockId === mockId && row.parentId === null);
  }
  private open(mockId: string) {
    return this.topLevel(mockId).filter((row) => row.deletedAt === null && row.resolvedAt === null);
  }
  private withReplies(row: MockCommentRecord) {
    return { ...row, replies: this.rows.filter((reply) => reply.parentId === row.id && reply.deletedAt === null) };
  }
}

const mockRow = (id: string, over: Partial<MockRecord> = {}): MockRecord => ({
  id, projectId: 'project-1', threadId: 'thread-1', ticketId: null, title: 'Inbox row', slug: id,
  createdByType: 'AGENT', createdById: 'agent-1', status: 'ACTIVE', latestVersion: 2, updatedAt: new Date(),
  approvedVersion: null, approvedAt: null, approvedByType: null, approvedById: null, targetRepoIds: [], ...over,
});

const PROJECT = projectMockScope('project-1');
const OTHER_PROJECT = projectMockScope('project-2');

describe('MockCommentsService', () => {
  let mocks: Map<string, MockRecord>;
  let repo: FakeComments;
  let entries: { key: string; summary: string }[];
  let publish: ReturnType<typeof vi.fn>;
  let threadGet: ReturnType<typeof vi.fn>;
  let svc: MockCommentsService;
  let threadDoor: { kind: string; createdById: string };

  beforeEach(() => {
    mocks = new Map([['mock-1', mockRow('mock-1')], ['mock-2', mockRow('mock-2', { threadId: 'thread-2' })]]);
    repo = new FakeComments((mockId) => mocks.get(mockId)?.projectId);
    entries = [];
    publish = vi.fn();
    threadGet = vi.fn(async () => ({ createdById: MEI.id, createdByType: 'USER' }));
    threadDoor = { kind: 'PROJECT', createdById: MEI.id };
    const mockRepo = {
      findById: async (mockId: string) => mocks.get(mockId) ?? null,
      findThreadDoor: async () => threadDoor,
      lockById: async (mockId: string) => mocks.get(mockId) ?? null,
      findVersion: async (mockId: string, version: number) =>
        mocks.has(mockId) && version >= 1 && version <= 2 ? { mockId, version } : null,
    };
    const mocksService = {
      get: async (scope: MockScope, mockId: string) => {
        const mock = mocks.get(mockId);
        if (!mock || !(await mockInScope(mockRepo, scope, mock))) throw new MockException(404, 'mocks.notFound');
        return mock;
      },
    };
    const audited = async (fn: () => Promise<unknown>, entriesOf: (result: unknown) => unknown) => {
      const result = await fn();
      entries.push(...[entriesOf(result)].flat() as { key: string; summary: string }[]);
      return result;
    };
    svc = new MockCommentsService(
      repo,
      mockRepo as unknown as MockRepository,
      mocksService as unknown as MocksService,
      { audited } as unknown as AuditRecorder,
      { publish } as unknown as ThreadEventBus,
      { run: (fn: () => Promise<unknown>) => fn() } as unknown as ITransactionManager,
      { get: threadGet } as unknown as ChatThreadRepository,
    );
  });

  const add = (body = 'Make it blue', over: { version?: number; anchor?: unknown; parentId?: string } = {}, actor: typeof KL | typeof MEI = KL) =>
    svc.create(actor, PROJECT, 'mock-1', { version: 1, body, ...over });

  const refusal = async (promise: Promise<unknown>) => {
    const error = await promise.then(() => null, (e: unknown) => e as MockException);
    expect(error).toBeInstanceOf(MockException);
    return { status: error.getStatus(), prefix: error.prefix, data: error.args };
  };

  it('creates a top-level comment on a version that exists, with a parsed anchor', async () => {
    const created = await add('  Make it blue  ', { version: 2, anchor: { ...ANCHOR, extra: 'dropped' } });

    expect(created).toEqual({
      id: 'comment-1', mockId: 'mock-1', version: 2, parentId: null, author: KL, body: 'Make it blue', anchor: ANCHOR,
      resolvedAt: null, resolvedBy: null, sentAt: null, pendingSend: false, createdAt: expect.any(Date), editedAt: null, deleted: false, replies: [],
    });
    expect(await svc.list(PROJECT, 'mock-1')).toEqual([created]);
  });

  it('removes control characters and carriage returns from a body, at create and at edit', async () => {
    const dirty = 'a\r\nb\tc\u0000\u000B\u000C\u001F\u007F\u009F\u2028\u2029d';

    const created = await add(dirty);
    expect(created.body).toBe('a\nb\tcd');
    expect((await svc.edit(KL, PROJECT, created.id, `${dirty}!`)).body).toBe('a\nb\tcd!');
  });

  it('refuses a version the mock never had with mocks.commentVersion', async () => {
    for (const version of [0, 3, 1.5, Number.NaN]) {
      expect(await refusal(add('x', { version }))).toMatchObject({ status: 400, prefix: 'mocks.commentVersion' });
    }
    expect(repo.rows).toHaveLength(0);
  });

  it('refuses an empty or 4001-character body with mocks.commentInvalid { field: "body" }', async () => {
    for (const body of ['', '   \n ', '\u0000\u2028', '\u200B\u202E\uFEFF', 'a'.repeat(MOCK_COMMENT_LIMITS.bodyMax + 1), undefined]) {
      expect(await refusal(svc.create(KL, PROJECT, 'mock-1', { version: 1, body })))
        .toMatchObject({ status: 400, prefix: 'mocks.commentInvalid', data: { field: 'body' } });
    }
    await expect(add(`${'a'.repeat(MOCK_COMMENT_LIMITS.bodyMax)}\r`)).resolves.toBeDefined();
    expect(repo.rows).toHaveLength(1);
  });

  it('refuses a bad anchor with mocks.commentInvalid naming the field', async () => {
    expect(await refusal(add('x', { anchor: { ...ANCHOR, x: 2 } })))
      .toMatchObject({ status: 400, prefix: 'mocks.commentInvalid', data: { field: 'x' } });
    expect(await refusal(add('x', { anchor: 'body' }))).toMatchObject({ data: { field: 'anchor' } });
  });

  it('creates a reply: same version as its parent, no anchor even if one is sent', async () => {
    const parent = await add('top', { version: 1 });

    const reply = await add('reply', { version: 2, parentId: parent.id, anchor: { nonsense: true } }, MEI);

    expect(reply).toMatchObject({ parentId: parent.id, version: 1, anchor: null, author: MEI, replies: [] });
    const [listed] = await svc.list(PROJECT, 'mock-1');
    expect(listed.replies).toEqual([reply]);
  });

  it('refuses a reply to a reply, to a deleted comment, and to a comment of another mock with mocks.commentInvalid { field: "parentId" }', async () => {
    const parent = await add();
    const reply = await add('reply', { parentId: parent.id });
    const gone = await add();
    await svc.remove(KL, PROJECT, gone.id, { canComment: true });
    const elsewhere = await svc.create(KL, PROJECT, 'mock-2', { version: 1, body: 'x' });

    for (const parentId of [reply.id, gone.id, elsewhere.id, 'nope']) {
      expect(await refusal(add('x', { parentId })))
        .toMatchObject({ status: 400, prefix: 'mocks.commentInvalid', data: { field: 'parentId' } });
    }
  });

  it('allows a reply to a resolved comment and leaves it resolved', async () => {
    const parent = await add();
    await svc.setResolved(MEI, PROJECT, parent.id, true);

    await add('still here', { parentId: parent.id });

    const [listed] = await svc.list(PROJECT, 'mock-1');
    expect(listed).toMatchObject({ resolvedBy: MEI, resolvedAt: expect.any(Date) });
    expect(listed.replies).toHaveLength(1);
  });

  it('refuses the 501st comment with mocks.commentTooMany', async () => {
    const parent = await add();
    for (let n = 2; n <= MOCK_COMMENT_LIMITS.perMock; n += 1) await add('r', { parentId: parent.id });

    expect(await refusal(add())).toMatchObject({ status: 409, prefix: 'mocks.commentTooMany' });
    expect(repo.rows).toHaveLength(MOCK_COMMENT_LIMITS.perMock);

    await svc.remove(KL, PROJECT, 'comment-2', { canComment: true });
    await expect(add()).resolves.toBeDefined();
  });

  it('refuses a person the edit and delete of a reply the assistant wrote for them', async () => {
    const parent = await add();
    const assistant = { type: 'ASSISTANT', id: KL.id } as const;
    const written = await svc.create(assistant, PROJECT, 'mock-1', { version: 1, body: 'Done', parentId: parent.id });

    expect(written.author).toEqual(assistant);
    expect(await refusal(svc.edit(KL, PROJECT, written.id, 'mine now')))
      .toMatchObject({ status: 403, prefix: 'mocks.commentNotYours' });
    expect(await refusal(svc.remove(KL, PROJECT, written.id, { canComment: true }))).toMatchObject({ status: 403, prefix: 'mocks.commentNotYours' });
  });

  describe('deleting the comment of another author', () => {
    const assistant = { type: 'ASSISTANT', id: MEI.id } as const;
    const written = (actor: typeof KL | typeof assistant = KL) =>
      svc.create(actor, PROJECT, 'mock-1', { version: 1, body: 'Make it blue' });
    const notYours = { status: 403, prefix: 'mocks.commentNotYours' };
    const deletedAt = (id: string) => repo.rows.find((row) => row.id === id)?.deletedAt;

    it('is allowed to a manager of any mock, audited under mock.manage', async () => {
      const comment = await written();
      threadGet.mockResolvedValue(null);

      await svc.remove(MEI, PROJECT, comment.id, { canComment: true, manage: { canAny: true } });

      expect(deletedAt(comment.id)).toBeInstanceOf(Date);
      expect(entries.at(-1)).toMatchObject({ key: 'mock.manage', summary: expect.stringContaining('deleted comment') });
    });

    it('is allowed to an own-row manager on a thread they created, and needs no mock.comment', async () => {
      const comment = await written();

      await svc.remove(MEI, PROJECT, comment.id, { canComment: false, manage: { canAny: false } });

      expect(deletedAt(comment.id)).toBeInstanceOf(Date);
      expect(threadGet).toHaveBeenCalledWith({ kind: 'project', projectId: 'project-1' }, 'thread-1');
    });

    it.each([
      ['another creator', { createdById: 'user-kl', createdByType: 'USER' }],
      ['the same id of another type', { createdById: MEI.id, createdByType: 'AGENT' }],
      ['no thread', null],
    ])('is refused to an own-row manager on a thread of %s', async (_label, thread) => {
      const comment = await written();
      threadGet.mockResolvedValue(thread);

      expect(await refusal(svc.remove(MEI, PROJECT, comment.id, { canComment: true, manage: { canAny: false } }))).toMatchObject(notYours);
      expect(deletedAt(comment.id)).toBeNull();
    });

    it('is refused to a commenter who does not manage mocks', async () => {
      const comment = await written();

      expect(await refusal(svc.remove(MEI, PROJECT, comment.id, { canComment: true }))).toMatchObject(notYours);
      expect(deletedAt(comment.id)).toBeNull();
    });

    it('covers a comment the assistant wrote under the id of the manager, who is not its author', async () => {
      const comment = await written(assistant);

      expect(await refusal(svc.remove(MEI, PROJECT, comment.id, { canComment: true }))).toMatchObject(notYours);
      await svc.remove(MEI, PROJECT, comment.id, { canComment: true, manage: { canAny: true } });

      expect(deletedAt(comment.id)).toBeInstanceOf(Date);
    });

    it('keeps the delete of your own comment to mock.comment, even for a manager', async () => {
      const comment = await written();

      await expect(svc.remove(KL, PROJECT, comment.id, { canComment: false, manage: { canAny: true } })).rejects.toBeInstanceOf(ForbiddenAppException);
      expect(deletedAt(comment.id)).toBeNull();

      await svc.remove(KL, PROJECT, comment.id, { canComment: true, manage: { canAny: true } });
      expect(entries.at(-1)).toMatchObject({ key: 'mock.comment' });
    });
  });

  it('lets only the author edit; sets editedAt; refuses a deleted comment', async () => {
    const parent = await add();
    await add('reply', { parentId: parent.id }, MEI);

    for (const other of [MEI, { type: 'AGENT', id: KL.id } as const]) {
      expect(await refusal(svc.edit(other, PROJECT, parent.id, 'mine now')))
        .toMatchObject({ status: 403, prefix: 'mocks.commentNotYours' });
      expect(await refusal(svc.remove(other, PROJECT, parent.id, { canComment: true }))).toMatchObject({ prefix: 'mocks.commentNotYours' });
    }
    const edited = await svc.edit(KL, PROJECT, parent.id, 'Make it green');
    expect(edited).toMatchObject({ body: 'Make it green', editedAt: expect.any(Date) });
    expect(edited.replies).toHaveLength(1);
    expect(await refusal(svc.edit(KL, PROJECT, parent.id, ' ')))
      .toMatchObject({ prefix: 'mocks.commentInvalid', data: { field: 'body' } });

    await svc.remove(KL, PROJECT, parent.id, { canComment: true });
    expect(await refusal(svc.edit(KL, PROJECT, parent.id, 'again')))
      .toMatchObject({ status: 404, prefix: 'mocks.commentNotFound' });
    expect(await refusal(svc.remove(KL, PROJECT, parent.id, { canComment: true }))).toMatchObject({ prefix: 'mocks.commentNotFound' });
    expect(await refusal(svc.setResolved(KL, PROJECT, parent.id, true))).toMatchObject({ prefix: 'mocks.commentNotFound' });
  });

  it('soft-deletes: a deleted comment with replies stays in the list as deleted with an empty body; one without replies leaves the list', async () => {
    const kept = await add('kept', { anchor: ANCHOR });
    const reply = await add('reply', { parentId: kept.id }, MEI);
    const lone = await add('lone');

    await svc.remove(KL, PROJECT, kept.id, { canComment: true });
    await svc.remove(KL, PROJECT, lone.id, { canComment: true });

    expect(await svc.list(PROJECT, 'mock-1')).toEqual([
      expect.objectContaining({ id: kept.id, deleted: true, body: '', anchor: null, replies: [reply] }),
    ]);
    expect(repo.rows).toHaveLength(3);

    await svc.remove(MEI, PROJECT, reply.id, { canComment: true });
    expect(await svc.list(PROJECT, 'mock-1')).toEqual([]);
  });

  it('resolves and reopens a top-level comment, recording who; refuses a reply with mocks.commentInvalid { field: "commentId" }', async () => {
    const parent = await add();
    const reply = await add('reply', { parentId: parent.id });
    const agent = { type: 'AGENT', id: 'agent-1' } as const;

    expect(await svc.setResolved(agent, PROJECT, parent.id, true))
      .toMatchObject({ resolvedBy: agent, resolvedAt: expect.any(Date), replies: [expect.objectContaining({ id: reply.id })] });
    entries = [];
    publish.mockClear();
    expect(await svc.setResolved(MEI, PROJECT, parent.id, true)).toMatchObject({ resolvedBy: agent });
    expect(entries).toEqual([]);
    expect(publish).not.toHaveBeenCalled();

    expect(await svc.setResolved(MEI, PROJECT, parent.id, false)).toMatchObject({ resolvedBy: null, resolvedAt: null });
    expect(await refusal(svc.setResolved(KL, PROJECT, reply.id, true)))
      .toMatchObject({ status: 400, prefix: 'mocks.commentInvalid', data: { field: 'commentId' } });
  });

  it('drops a held send from a comment that is edited or deleted, and keeps it on one that is resolved', async () => {
    const [edited, removed, resolved] = [await add('edited'), await add('removed'), await add('resolved')];
    await repo.markPending(asRead(edited.id, removed.id, resolved.id), 'mock-send-abc');

    expect(await svc.edit(KL, PROJECT, edited.id, 'new text')).toMatchObject({ pendingSend: false });
    await svc.remove(KL, PROJECT, removed.id, { canComment: true });
    expect(await svc.setResolved(KL, PROJECT, resolved.id, true)).toMatchObject({ pendingSend: true });

    expect(repo.rows.map((row) => row.pendingSendId)).toEqual([null, null, 'mock-send-abc']);
  });

  it("returns the messages' comments to unsent in one call, answers how many, and touches no other", async () => {
    const [first, second, other] = [await add('first'), await add('second'), await add('other')];
    await svc.markSent(asRead(first.id), 'message-1', new Date());
    await svc.markSent(asRead(second.id), 'message-2', new Date());
    await svc.markSent(asRead(other.id), 'message-3', new Date());

    expect(await svc.unmarkForMessages(['message-1', 'message-2'])).toBe(2);

    expect((await svc.openUnsent(PROJECT, 'mock-1', 10)).map((c) => c.id)).toEqual([first.id, second.id]);
    expect(repo.rows.map((row) => row.sentMessageId ?? null)).toEqual([null, null, 'message-3']);
    expect(await svc.unmarkForMessages(['message-1', 'message-2'])).toBe(0);
  });

  it('counts open (unresolved, undeleted, top-level) and unsent per mock', async () => {
    const sent = await add('sent');
    const unsent = await add('unsent');
    await add('reply', { parentId: unsent.id });
    const resolved = await add('resolved');
    await svc.setResolved(KL, PROJECT, resolved.id, true);
    const gone = await add('gone');
    await svc.remove(KL, PROJECT, gone.id, { canComment: true });
    const at = new Date(Date.UTC(2026, 1, 1));
    expect(await svc.markSent(asRead(sent.id), 'message-1', at)).toBe(1);
    expect(await svc.markSent(asRead(sent.id), 'message-2', new Date())).toBe(0);

    expect(await svc.counts(PROJECT, ['mock-1', 'mock-2'])).toEqual(new Map([
      ['mock-1', { open: 2, unsent: 1 }],
      ['mock-2', { open: 0, unsent: 0 }],
    ]));
    expect(repo.rows[0]).toMatchObject({ sentAt: at, sentMessageId: 'message-1' });
    expect((await svc.openUnsent(PROJECT, 'mock-1', 10)).map((c) => c.id)).toEqual([unsent.id]);
  });

  it("narrows openUnsent to one author's own comments before the limit, never the assistant's under their id", async () => {
    await svc.create(MEI, PROJECT, 'mock-1', { version: 1, body: 'theirs' });
    await svc.create({ type: 'ASSISTANT', id: KL.id }, PROJECT, 'mock-1', { version: 1, body: 'assistant' });
    const mine = await add('mine');

    expect((await svc.openUnsent(PROJECT, 'mock-1', 1, KL)).map((c) => c.id)).toEqual([mine.id]);
  });

  describe('openUnsent for the last person who acted on a comment', () => {
    const sentByMei = async (body = 'theirs') => {
      const comment = await svc.create(MEI, PROJECT, 'mock-1', { version: 1, body });
      await svc.markSent(asRead(comment.id), `message-${comment.id}`, new Date());
      return comment;
    };
    const idsFor = async (by: typeof KL | typeof MEI) =>
      (await svc.openUnsent(PROJECT, 'mock-1', 10, by)).map((c) => c.id);

    it.each([
      ['replies to it', (id: string) => add('again', { parentId: id })],
      ['reopens it', async (id: string) => {
        await svc.setResolved(MEI, PROJECT, id, true);
        await svc.setResolved(KL, PROJECT, id, false);
      }],
    ])('carries it when the person %s, and still carries it for its author', async (_name, act) => {
      const theirs = await sentByMei();
      await svc.create(MEI, PROJECT, 'mock-1', { version: 1, body: 'never sent' });

      await act(theirs.id);

      expect(await idsFor(KL)).toEqual([theirs.id]);
      expect(await idsFor(MEI)).toContain(theirs.id);
    });

    const SAM = { type: 'USER', id: 'user-sam' } as const;
    const AGENT = { type: 'AGENT', id: 'agent-1' } as const;
    const ASSISTANT = { type: 'ASSISTANT', id: 'user-sam' } as const;
    const lastActor = () => [repo.rows[0].lastActorType, repo.rows[0].lastActorId];
    const reply = (actor: typeof KL | typeof SAM | typeof AGENT | typeof ASSISTANT, parentId: string) =>
      svc.create(actor, PROJECT, 'mock-1', { version: 1, body: 'reply', parentId });
    const never = () => svc.create(MEI, PROJECT, 'mock-1', { version: 1, body: 'never sent' });

    it('records a reply to a comment that was never sent, and the next person to reply replaces it', async () => {
      const theirs = await never();

      await reply(KL, theirs.id);
      expect(await idsFor(KL)).toEqual([theirs.id]);
      expect(await idsFor(MEI)).toEqual([theirs.id]);

      await reply(SAM, theirs.id);
      expect(lastActor()).toEqual(['USER', SAM.id]);
      expect(await idsFor(KL)).toEqual([]);
      expect((await svc.openUnsent(PROJECT, 'mock-1', 10, SAM)).map((c) => c.id)).toEqual([theirs.id]);
    });

    it('records the author who edits a comment that is already unsent', async () => {
      const own = await never();
      await reply(KL, own.id);

      await svc.edit(MEI, PROJECT, own.id, 'reworded');

      expect(lastActor()).toEqual(['USER', MEI.id]);
    });

    it('keeps the person once the comment is sent, and carries it for them again if the message is lost', async () => {
      const theirs = await sentByMei();
      await reply(KL, theirs.id);

      await svc.markSent(await svc.openUnsent(PROJECT, 'mock-1', 10), 'message-2', new Date());
      expect(lastActor()).toEqual(['USER', KL.id]);
      await svc.unmarkForMessages(['message-2']);

      expect(await idsFor(KL)).toEqual([theirs.id]);
    });

    it.each([['an agent', AGENT], ['the assistant', ASSISTANT]])('changes nothing for a reply by %s', async (_name, actor) => {
      const theirs = await never();
      await reply(KL, theirs.id);

      await reply(actor, theirs.id);

      expect(lastActor()).toEqual(['USER', KL.id]);
    });

    it('records nothing for a reply to, or an edit of, a resolved comment', async () => {
      const own = await never();
      await svc.setResolved(MEI, PROJECT, own.id, true);

      await reply(KL, own.id);
      await svc.edit(MEI, PROJECT, own.id, 'reworded');

      expect(lastActor()).toEqual([null, null]);
    });
  });

  it('answers openUnsent oldest first, at most the limit', async () => {
    const first = await add('1');
    const second = await add('2');
    await add('3');

    expect((await svc.openUnsent(PROJECT, 'mock-1', 2)).map((c) => c.id)).toEqual([first.id, second.id]);
  });

  it('answers mocks.notFound for a mock of another project and mocks.commentNotFound for a comment of another project', async () => {
    const comment = await add();
    const notFound = { status: 404, prefix: 'mocks.notFound' };
    const commentNotFound = { status: 404, prefix: 'mocks.commentNotFound' };

    expect(await refusal(svc.create(KL, OTHER_PROJECT, 'mock-1', { version: 1, body: 'x' }))).toMatchObject(notFound);
    expect(await refusal(svc.list(OTHER_PROJECT, 'mock-1'))).toMatchObject(notFound);
    expect(await refusal(svc.openUnsent(OTHER_PROJECT, 'mock-1', 5))).toMatchObject(notFound);
    expect(await refusal(svc.edit(KL, OTHER_PROJECT, comment.id, 'x'))).toMatchObject(commentNotFound);
    expect(await refusal(svc.remove(KL, OTHER_PROJECT, comment.id, { canComment: true }))).toMatchObject(commentNotFound);
    expect(await refusal(svc.setResolved(KL, OTHER_PROJECT, comment.id, true))).toMatchObject(commentNotFound);
    expect(await refusal(svc.edit(KL, PROJECT, 'nope', 'x'))).toMatchObject(commentNotFound);
  });

  it('refuses create on an ARCHIVED mock with mocks.archived', async () => {
    mocks.set('mock-1', mockRow('mock-1', { status: 'ARCHIVED' }));

    expect(await refusal(add())).toMatchObject({ status: 409, prefix: 'mocks.archived' });
  });

  it('refuses edit, remove and setResolved on an ARCHIVED mock with mocks.archived', async () => {
    const { id } = await add();
    mocks.set('mock-1', mockRow('mock-1', { status: 'ARCHIVED' }));
    const archived = { status: 409, prefix: 'mocks.archived' };
    const before = repo.rows;

    expect(await refusal(svc.edit(KL, PROJECT, id, 'x'))).toMatchObject(archived);
    expect(await refusal(svc.remove(KL, PROJECT, id, { canComment: true }))).toMatchObject(archived);
    expect(await refusal(svc.setResolved(KL, PROJECT, id, true))).toMatchObject(archived);
    expect(await refusal(svc.setResolved(KL, PROJECT, id, false))).toMatchObject(archived);
    expect(repo.rows).toBe(before);
  });

  it('writes an audit entry for an edit with the new length and never the body', async () => {
    const { id } = await add('secret words');
    entries = [];

    await svc.edit(KL, PROJECT, id, 'new secret');

    expect(entries).toEqual([{
      key: 'mock.comment', resourceType: 'mock-comment', resourceId: id, projectId: 'project-1',
      summary: `edited comment ${id} on mock mock-1, 10 characters`,
    }]);
  });

  it('answers requireOnMock with mocks.commentNotFound for a comment of another mock', async () => {
    const { id } = await add();

    await expect(svc.requireOnMock('mock-1', id)).resolves.toBeUndefined();
    for (const [mockId, commentId] of [['mock-2', id], ['mock-1', 'nope']]) {
      expect(await refusal(svc.requireOnMock(mockId, commentId))).toMatchObject({ status: 404, prefix: 'mocks.commentNotFound' });
    }
  });

  it('locates a live comment of the project, and no other', async () => {
    const { id } = await add();

    await expect(svc.locate(PROJECT, id)).resolves.toEqual({ mockId: 'mock-1', version: 1 });
    for (const [projectId, commentId] of [['project-2', id], ['project-1', 'nope']]) {
      expect(await refusal(svc.locate({ kind: 'project', projectId }, commentId))).toMatchObject({ status: 404, prefix: 'mocks.commentNotFound' });
    }
    await svc.remove(KL, PROJECT, id, { canComment: true });
    expect(await refusal(svc.locate(PROJECT, id))).toMatchObject({ prefix: 'mocks.commentNotFound' });
  });

  it('publishes one thread event per change and writes an audit entry for create, edit, resolve and delete', async () => {
    const { id } = await add('secret words');
    await svc.edit(KL, PROJECT, id, 'other secret');
    await svc.setResolved(KL, PROJECT, id, true);
    await svc.setResolved(KL, PROJECT, id, false);
    await svc.remove(KL, PROJECT, id, { canComment: true });

    expect(publish.mock.calls.map(([event]) => [event.type, event.threadId])).toEqual(Array(5).fill(['thread', 'thread-1']));
    const common = { key: 'mock.comment', resourceType: 'mock-comment', resourceId: id, projectId: 'project-1' };
    expect(entries).toEqual([
      { ...common, summary: `commented on mock mock-1 v1: comment ${id}, 12 characters` },
      { ...common, summary: `edited comment ${id} on mock mock-1, 12 characters` },
      { ...common, summary: `resolved comment ${id} on mock mock-1, 12 characters` },
      { ...common, summary: `reopened comment ${id} on mock mock-1, 12 characters` },
      { ...common, summary: `deleted comment ${id} on mock mock-1, 12 characters` },
    ]);
  });

  describe('feedback added after a send', () => {
    const AGENT = { type: 'AGENT', id: 'agent-1' } as const;
    const delivered = {
      sent: async (id: string) => { await svc.markSent(asRead(id), 'message-1', new Date()); },
      held: async (id: string) => { await svc.markPending(asRead(id), 'mock-send-abc'); },
    };
    const stored = (id: string) => repo.rows.find((row) => row.id === id);
    const marks = (id: string) => {
      const row = stored(id);
      return [row.sentAt !== null, row.sentMessageId ?? null, row.pendingSendId, row.sendSeq];
    };
    const unsentAgain = [false, null, null, 1];
    const unsentIds = async () => (await svc.openUnsent(PROJECT, 'mock-1', 10)).map((c) => [c.id, c.sendSeq]);

    it.each(['sent', 'held'] as const)('returns a %s comment to unsent when its author edits it', async (state) => {
      const { id } = await add();
      await delivered[state](id);

      expect(await svc.edit(KL, PROJECT, id, 'Make it green')).toMatchObject({ sentAt: null, pendingSend: false });

      expect(marks(id)).toEqual(unsentAgain);
      expect(await unsentIds()).toEqual([[id, 1]]);
    });

    it('counts the change on an edited comment that is unsent, and changes nothing else but the body and who acted', async () => {
      const { id } = await add();
      const before = stored(id);

      await svc.edit(KL, PROJECT, id, 'Make it green');

      expect(stored(id)).toEqual({
        ...before, body: 'Make it green', editedAt: expect.any(Date), lastActorType: 'USER', lastActorId: KL.id, sendSeq: 1, sentMessageId: null,
      });
    });

    const inFlight: [string, (id: string) => Promise<unknown>][] = [
      ['edited by its author', (id) => svc.edit(KL, PROJECT, id, 'Make it green')],
      ['replied to by a person', (id) => add('Not that blue', { parentId: id }, MEI)],
      ['resolved, replied to and reopened', async (id) => {
        await svc.setResolved(KL, PROJECT, id, true);
        await add('Not that blue', { parentId: id }, MEI);
        await svc.setResolved(KL, PROJECT, id, false);
      }],
      ['resolved, edited and reopened', async (id) => {
        await svc.setResolved(KL, PROJECT, id, true);
        await svc.edit(KL, PROJECT, id, 'Make it green');
        await svc.setResolved(KL, PROJECT, id, false);
      }],
    ];

    it.each(inFlight)('neither marks nor holds a comment %s after the send read it', async (_name, act) => {
      const { id } = await add();
      const read = await svc.openUnsent(PROJECT, 'mock-1', 10);

      await act(id);

      expect(await svc.markSent(read, 'message-1', new Date())).toBe(0);
      expect(await svc.countChanged(read)).toBe(1);
      await svc.markPending(read, 'mock-send-abc');
      expect(marks(id)).toEqual([false, null, null, expect.any(Number)]);
    });

    it.each([['an agent', AGENT], ['the assistant', { type: 'ASSISTANT', id: KL.id } as const]])(
      'still marks a comment %s replied to after the send read it', async (_name, actor) => {
        const { id } = await add();
        const read = await svc.openUnsent(PROJECT, 'mock-1', 10);

        await svc.create(actor, PROJECT, 'mock-1', { version: 1, body: 'Done', parentId: id });

        expect(await svc.markSent(read, 'message-1', new Date())).toBe(1);
      });

    it.each(['sent', 'held'] as const)('returns a %s comment to unsent when a person replies to it', async (state) => {
      const { id } = await add();
      await delivered[state](id);

      await add('Not that blue', { parentId: id }, MEI);

      expect(marks(id)).toEqual(unsentAgain);
    });

    it('keeps a sent comment sent when an agent replies to it', async () => {
      const { id } = await add();
      await delivered.sent(id);

      await svc.create(AGENT, PROJECT, 'mock-1', { version: 1, body: 'Which blue?', parentId: id });

      expect(marks(id)).toEqual([true, 'message-1', null, 0]);
    });

    it('keeps a sent comment sent when the assistant replies to it, resolves it or reopens it for a person', async () => {
      const { id } = await add();
      await delivered.sent(id);
      const assistant = { type: 'ASSISTANT', id: MEI.id } as const;

      await svc.create(assistant, PROJECT, 'mock-1', { version: 1, body: 'Done', parentId: id });
      expect(marks(id)).toEqual([true, 'message-1', null, 0]);

      await svc.setResolved(assistant, PROJECT, id, true);
      await svc.setResolved(assistant, PROJECT, id, false);
      expect(marks(id)).toEqual([true, 'message-1', null, 0]);
    });

    it('keeps a resolved comment sent when a person replies to it', async () => {
      const { id } = await add();
      await delivered.sent(id);
      await svc.setResolved(AGENT, PROJECT, id, true);

      await add('thanks', { parentId: id }, MEI);

      expect(marks(id)).toEqual([true, 'message-1', null, 0]);
    });

    it.each(['sent', 'held'] as const)('returns a %s comment to unsent when a person reopens it', async (state) => {
      const { id } = await add();
      await delivered[state](id);
      await svc.setResolved(AGENT, PROJECT, id, true);

      expect(await svc.setResolved(MEI, PROJECT, id, false)).toMatchObject({ sentAt: null, pendingSend: false });

      expect(marks(id)).toEqual(unsentAgain);
    });

    it('keeps a comment sent when an agent reopens it, when it is resolved, and when a reopen changes nothing', async () => {
      const { id } = await add();
      await delivered.sent(id);
      await svc.setResolved(MEI, PROJECT, id, false);
      await svc.setResolved(MEI, PROJECT, id, true);
      await svc.setResolved(AGENT, PROJECT, id, false);

      expect(marks(id)).toEqual([true, 'message-1', null, 0]);
    });

    it('counts a return to unsent when the message is never delivered', async () => {
      const { id } = await add();
      await delivered.sent(id);

      await svc.unmarkForMessages(['message-1']);

      expect(marks(id)).toEqual(unsentAgain);
    });
  });

  describe('through the workspace door', () => {
    const MINE = { kind: 'workspace', userId: MEI.id } as const;
    const THEIRS = { kind: 'workspace', userId: KL.id } as const;
    const input = { version: 1, body: 'Make it blue' };

    beforeEach(() => { threadDoor = { kind: 'WORKSPACE', createdById: MEI.id }; });

    it('records every change under the workspace keys and in no project\'s log', async () => {
      const comment = await svc.create(MEI, MINE, 'mock-1', input);
      await svc.edit(MEI, MINE, comment.id, 'Make it green');
      await svc.setResolved(MEI, MINE, comment.id, true);
      await svc.remove(MEI, MINE, comment.id, { canComment: true });

      expect(entries).toHaveLength(4);
      for (const entry of entries) expect(entry).toMatchObject({ key: 'mock.workspace.comment', projectId: null });
    });

    it('lets the owner delete another author\'s comment under the manage key, without reading the thread', async () => {
      const comment = await svc.create({ type: 'AGENT', id: 'agent-1' }, MINE, 'mock-1', input);

      await svc.remove(MEI, MINE, comment.id, { canComment: true, manage: { canAny: false } });

      expect(entries[1]).toMatchObject({ key: 'mock.workspace.manage', projectId: null });
      expect(threadGet).not.toHaveBeenCalled();
    });

    it('is closed to the project door and to every other person', async () => {
      const comment = await svc.create(MEI, MINE, 'mock-1', input);

      for (const scope of [PROJECT, THEIRS]) {
        expect(await refusal(svc.create(KL, scope, 'mock-1', input))).toMatchObject({ prefix: 'mocks.notFound' });
        expect(await refusal(svc.list(scope, 'mock-1'))).toMatchObject({ prefix: 'mocks.notFound' });
        expect(await refusal(svc.openUnsent(scope, 'mock-1', 5))).toMatchObject({ prefix: 'mocks.notFound' });
        for (const refused of [
          () => svc.edit(MEI, scope, comment.id, 'x'),
          () => svc.remove(MEI, scope, comment.id, { canComment: true }),
          () => svc.setResolved(MEI, scope, comment.id, true),
          () => svc.locate(scope, comment.id),
        ]) {
          expect(await refusal(refused())).toMatchObject({ status: 404, prefix: 'mocks.commentNotFound' });
        }
      }
      expect(repo.rows).toHaveLength(1);
      expect(entries).toHaveLength(1);
    });
  });
});

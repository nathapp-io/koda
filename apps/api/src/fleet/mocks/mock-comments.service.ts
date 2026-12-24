import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ForbiddenAppException } from '@nathapp/nestjs-common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { bookkeeping } from '../../action-context/audit-coverage';
import { AuditRecorder, type AuditRecordInput } from '../../audit/audit-recorder.service';
import { ThreadEventBus } from '../../live/thread-event-bus';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { MOCK_COMMENT_LIMITS, cleanCommentBody, parseAnchor, type MockAnchor } from './mock-comment-rules';
import {
  MOCK_COMMENT_REPOSITORY,
  type CommentRead,
  type MockCommentChanges,
  type MockCommentRecord,
  type MockCommentRepository,
  type MockCommentWithReplies,
} from './mock-comment.repository';
import { ownsMockThread } from './mock-owner';
import { MockException } from './mock.exception';
import { auditProjectId, mockInScope, mockKey, type MockKey, type MockScope } from './mock-scope';
import { MOCK_REPOSITORY, type MockRecord, type MockRepository } from './mock.repository';
import { MocksService, type Actor } from './mocks.service';

/** Who writes or resolves a comment. `ASSISTANT` is a thread's assistant, and its id is the person it acted for. */
export type CommentActor = Actor | { type: 'ASSISTANT'; id: string };

export type CommentView = {
  id: string;
  mockId: string;
  version: number;
  parentId: string | null;
  author: CommentActor;
  body: string;
  anchor: MockAnchor | null;
  resolvedAt: Date | null;
  resolvedBy: CommentActor | null;
  sentAt: Date | null;
  /** A held send carries the comment and its message does not exist yet. */
  pendingSend: boolean;
  createdAt: Date;
  editedAt: Date | null;
  deleted: boolean;
  /** Empty for a reply. */
  replies: CommentView[];
};

/**
 * A comment the next send carries, with the count that is part of that send's client message id and that its
 * marks are conditional on.
 */
export type UnsentCommentView = CommentView & { sendSeq: number };

export type CommentCounts = { open: number; unsent: number };

/** What the caller of a delete may do: `mock.comment`, and `mock.manage` with its any-row form, else absent. */
export type CommentDeletePermissions = { canComment: boolean; manage?: { canAny: boolean } };

type NewCommentInput = { version: number; body: string; anchor?: unknown; parentId?: string };

/** What a new comment takes from where it is put: its parent's version, or a checked version and anchor. */
type Placement = { parentId: string | null; version: number; anchor: MockAnchor | null };

/** A comment that may be changed, and its mock, read under the mock's row lock. */
type Locked = { comment: MockCommentRecord; mock: MockRecord };

const MAX_VERSION = 2_147_483_647;

/**
 * Comments on mocks. A mock the scope's door does not reach does not exist here, and neither do its comments. Every
 * change runs under a lock on the `Mock` row, so the per-mock limit and the state it checks still hold when it writes.
 * Who may read a thread's mocks within a door is the caller's rule, as with `MocksService`.
 */
@Injectable()
export class MockCommentsService {
  constructor(
    @Inject(MOCK_COMMENT_REPOSITORY) private readonly comments: MockCommentRepository,
    @Inject(MOCK_REPOSITORY) private readonly mockRows: MockRepository,
    private readonly mocks: MocksService,
    @Inject(AuditRecorder) private readonly audit: Pick<AuditRecorder, 'audited'>,
    private readonly threadEvents: ThreadEventBus,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: Pick<ChatThreadRepository, 'get'>,
  ) {}

  /** Top-level comments oldest first. A deleted one is kept, emptied, while it still has replies. */
  async list(scope: MockScope, mockId: string): Promise<CommentView[]> {
    await this.mocks.get(scope, mockId);
    return (await this.comments.listThreads(mockId)).map(toThreadView);
  }

  /** For mocks the caller has resolved through this scope. */
  async counts(scope: MockScope, mockIds: string[]): Promise<Map<string, CommentCounts>> {
    const open = await this.comments.findOpen(scope.kind === 'project' ? scope.projectId : null, mockIds);
    return new Map(
      mockIds.map((mockId) => {
        const rows = open.filter((row) => row.mockId === mockId);
        return [mockId, { open: rows.length, unsent: rows.filter((row) => row.sentAt === null).length }];
      }),
    );
  }

  async create(actor: CommentActor, scope: MockScope, mockId: string, input: NewCommentInput): Promise<CommentView> {
    const { row, threadId } = await this.audit.audited(
      async () => {
        const mock = await this.mockRows.lockById(mockId);
        if (!mock || !(await mockInScope(this.mockRows, scope, mock))) throw new MockException(404, 'mocks.notFound');
        if (mock.status === 'ARCHIVED') throw new MockException(409, 'mocks.archived');
        const body = checkedBody(input.body);
        const parent = input.parentId ? await this.parentOf(mockId, input.parentId) : null;
        const placement = parent
          ? { parentId: parent.id, version: parent.version, anchor: null }
          : await this.asTopLevel(mockId, input);
        if ((await this.comments.countLive(mockId)) >= MOCK_COMMENT_LIMITS.perMock) {
          throw new MockException(409, 'mocks.commentTooMany');
        }
        const created = await this.comments.create({ mockId, ...placement, body, authorType: actor.type, authorId: actor.id });
        // A person's answer is news to the agent. A resolved comment is not sent to it, so it stays as it is.
        if (parent && actor.type === 'USER' && parent.resolvedAt === null) {
          await this.comments.returnChanged(parent.id);
          await this.comments.update(parent.id, lastActedBy(actor));
        }
        return { row: created, threadId: mock.threadId, projectId: auditProjectId(scope, mock) };
      },
      ({ row: created, projectId }) =>
        auditEntry(
          scope,
          projectId,
          created,
          `commented on mock ${mockId} v${created.version}: comment ${created.id}, ${created.body.length} characters`,
        ),
    );
    this.announce(threadId);
    return toView(row);
  }

  async edit(actor: CommentActor, scope: MockScope, commentId: string, body: string): Promise<CommentView> {
    const { view, threadId } = await this.audit.audited(
      async () => {
        const { comment, mock } = await this.lockComment(scope, commentId);
        assertAuthor(actor, comment);
        const open = comment.parentId === null && comment.resolvedAt === null;
        const changes = { body: checkedBody(body), editedAt: new Date(), ...(open ? lastActedBy(actor) : {}) };
        // A message that was sent, is held or is being sent carries the old text, so the comment goes again. A
        // person's edit counts even on an unsent comment, resolved or not: a send may have read it already.
        if (actor.type === 'USER') await this.comments.returnChanged(commentId);
        else await this.comments.returnToUnsent(commentId);
        const updated = await this.comments.update(commentId, changes);
        const projectId = auditProjectId(scope, mock);
        return { updated, view: await this.viewWithReplies(updated), threadId: mock.threadId, projectId };
      },
      ({ updated, projectId }) => auditEntry(scope, projectId, updated, changeSummary('edited', updated)),
    );
    this.announce(threadId);
    return view;
  }

  /**
   * Soft: the row stays, and so do its replies. The author deletes with the scope's comment key (`canComment`); anyone
   * else needs `manage`, the caller's manage key, whose own-row form covers the threads they created.
   */
  async remove(
    actor: CommentActor,
    scope: MockScope,
    commentId: string,
    permissions: CommentDeletePermissions,
  ): Promise<void> {
    const { threadId } = await this.audit.audited(
      async () => {
        const { comment, mock } = await this.lockComment(scope, commentId);
        const key = await this.deletionKey(actor, scope, comment, mock, permissions);
        await this.comments.update(commentId, { deletedAt: new Date(), pendingSendId: null });
        return { comment, key, threadId: mock.threadId, projectId: auditProjectId(scope, mock) };
      },
      ({ comment, key, projectId }) => ({ ...auditEntry(scope, projectId, comment, changeSummary('deleted', comment)), key }),
    );
    this.announce(threadId);
  }

  /** Changes nothing when the comment is already as asked, so the first resolver stays recorded. */
  async setResolved(actor: CommentActor, scope: MockScope, commentId: string, resolved: boolean): Promise<CommentView> {
    const { view, threadId, changed } = await this.audit.audited(
      async () => {
        const { comment, mock } = await this.lockComment(scope, commentId);
        if (comment.parentId !== null) throw new MockException(400, 'mocks.commentInvalid', { field: 'commentId' });
        const changes = (comment.resolvedAt !== null) !== resolved;
        // What a person reopens was not answered to their liking: the agent has to hear of it again.
        if (changes && !resolved && actor.type === 'USER') await this.comments.returnChanged(commentId);
        const current = changes
          ? await this.comments.update(commentId, {
              resolvedAt: resolved ? new Date() : null,
              resolvedByType: resolved ? actor.type : null,
              resolvedById: resolved ? actor.id : null,
              ...(resolved ? {} : lastActedBy(actor)),
            })
          : comment;
        return {
          view: await this.viewWithReplies(current), threadId: mock.threadId, changed: changes ? current : null,
          projectId: auditProjectId(scope, mock),
        };
      },
      (result) =>
        result.changed
          ? auditEntry(scope, result.projectId, result.changed, changeSummary(resolved ? 'resolved' : 'reopened', result.changed))
          : [],
    );
    if (changed) this.announce(threadId);
    return view;
  }

  /** For a caller that names a comment alone: its mock and version. A deleted comment is not found. */
  async locate(scope: MockScope, commentId: string): Promise<{ mockId: string; version: number }> {
    const comment = await this.comments.findById(commentId);
    const mock = comment && (await this.mockRows.findById(comment.mockId));
    if (!comment || comment.deletedAt !== null || !mock || !(await mockInScope(this.mockRows, scope, mock))) {
      throw new MockException(404, 'mocks.commentNotFound');
    }
    return { mockId: comment.mockId, version: comment.version };
  }

  /** For the routes, which name a comment under its mock. A deleted comment is refused by the change itself. */
  async requireOnMock(mockId: string, commentId: string): Promise<void> {
    const comment = await this.comments.findById(commentId);
    if (comment?.mockId !== mockId) throw new MockException(404, 'mocks.commentNotFound');
  }

  /** Display names by user or agent id; an id that names neither is absent. */
  async principalNames(ids: readonly string[]): Promise<Map<string, string>> {
    return this.comments.findPrincipalNames(ids);
  }

  /** The open comments not yet sent to the agent, oldest first; with `by`, only those `by` wrote or was the last to act on. */
  async openUnsent(scope: MockScope, mockId: string, limit: number, by?: CommentActor): Promise<UnsentCommentView[]> {
    await this.mocks.get(scope, mockId);
    const rows = await this.comments.listOpenUnsent(mockId, limit, by);
    return rows.map((row) => ({ ...toThreadView(row), sendSeq: row.sendSeq }));
  }

  /**
   * For the sender, which has already checked the comments against its scope. Answers how many of them are sent
   * as this message. One changed since it was read stays unsent. One marked before is left as it is, and counted
   * only if it was marked with this message.
   */
  async markSent(read: readonly CommentRead[], messageId: string, at: Date): Promise<number> {
    return this.comments.markSent(read, messageId, at);
  }

  /** For the sender, in the transaction of its mark: how many of those comments that mark passed over as changed. */
  async countChanged(read: readonly CommentRead[]): Promise<number> {
    return this.comments.countChanged(read);
  }

  /** For the sender, whose send is held: the comments wait for the message of that id. */
  async markPending(read: readonly CommentRead[], sendId: string): Promise<void> {
    await bookkeeping('mock.comment-pending', () => this.comments.markPending(read, sendId));
  }

  /** The message a held send waited for now exists: its comments are sent. Answers how many. */
  async markDelivered(message: { threadId: string; messageId: string; clientMessageId: string }): Promise<number> {
    return bookkeeping('mock.comment-delivered', () => this.comments.markDelivered(message, new Date()));
  }

  /** The messages will never reach the agent: their comments are unsent again. Answers how many. */
  async unmarkForMessages(messageIds: readonly string[]): Promise<number> {
    return bookkeeping('mock.comment-unsent', () => this.comments.unmarkForMessages(messageIds));
  }

  /** The comment a reply goes under, whose version the reply takes. */
  private async parentOf(mockId: string, parentId: string): Promise<MockCommentRecord> {
    const parent = await this.comments.findById(parentId);
    if (!parent || parent.mockId !== mockId || parent.parentId !== null || parent.deletedAt !== null) {
      throw new MockException(400, 'mocks.commentInvalid', { field: 'parentId' });
    }
    return parent;
  }

  private async asTopLevel(mockId: string, { version, anchor }: NewCommentInput): Promise<Placement> {
    const known = Number.isInteger(version) && version > 0 && version <= MAX_VERSION;
    if (!known || !(await this.mockRows.findVersion(mockId, version))) throw new MockException(400, 'mocks.commentVersion');
    const checked = parseAnchor(anchor);
    if (checked.ok === false) throw new MockException(400, 'mocks.commentInvalid', { field: checked.field });
    return { parentId: null, version, anchor: checked.anchor };
  }

  /** For a change to a comment: call inside a transaction. The comment is read again once the lock is held. */
  private async lockComment(scope: MockScope, commentId: string): Promise<Locked> {
    const found = await this.comments.findById(commentId);
    const mock = found && (await this.mockRows.lockById(found.mockId));
    const comment = mock && (await mockInScope(this.mockRows, scope, mock)) ? await this.comments.findById(commentId) : null;
    if (!comment || comment.deletedAt !== null) throw new MockException(404, 'mocks.commentNotFound');
    if (mock.status === 'ARCHIVED') throw new MockException(409, 'mocks.archived');
    return { comment, mock };
  }

  /** The key the caller deletes this comment under, else the refusal. */
  private async deletionKey(
    actor: CommentActor,
    scope: MockScope,
    comment: MockCommentRecord,
    mock: MockRecord,
    { canComment, manage }: CommentDeletePermissions,
  ): Promise<MockKey> {
    if (isAuthor(actor, comment)) {
      if (!canComment) throw new ForbiddenAppException({}, 'permissions');
      return mockKey(scope, 'comment');
    }
    if (manage && (manage.canAny || (await ownsMockThread(this.threads, actor, mock, scope)))) return mockKey(scope, 'manage');
    throw new MockException(403, 'mocks.commentNotYours');
  }

  private async viewWithReplies(comment: MockCommentRecord): Promise<CommentView> {
    const replies = comment.parentId === null ? await this.comments.findReplies(comment.id) : [];
    return toView(comment, replies.map((reply) => toView(reply)));
  }

  private announce(threadId: string): void {
    this.threadEvents.publish({ id: randomUUID(), threadId, type: 'thread', at: new Date().toISOString() });
  }
}

/** What a person's reply, edit or reopening records on the comment; an agent or the assistant records nothing. */
function lastActedBy({ type, id }: CommentActor): MockCommentChanges {
  return type === 'USER' ? { lastActorType: type, lastActorId: id } : {};
}

function checkedBody(raw: unknown): string {
  const body = typeof raw === 'string' ? cleanCommentBody(raw).trim() : '';
  if (body.length === 0 || body.length > MOCK_COMMENT_LIMITS.bodyMax) {
    throw new MockException(400, 'mocks.commentInvalid', { field: 'body' });
  }
  return body;
}

function isAuthor(actor: CommentActor, comment: MockCommentRecord): boolean {
  return comment.authorType === actor.type && comment.authorId === actor.id;
}

function assertAuthor(actor: CommentActor, comment: MockCommentRecord): void {
  if (!isAuthor(actor, comment)) throw new MockException(403, 'mocks.commentNotYours');
}

/** Ids and a length only: a body never reaches the audit log. */
function changeSummary(verb: string, comment: MockCommentRecord): string {
  return `${verb} comment ${comment.id} on mock ${comment.mockId}, ${comment.body.length} characters`;
}

function auditEntry(scope: MockScope, projectId: string | null, comment: MockCommentRecord, summary: string): AuditRecordInput {
  return { key: mockKey(scope, 'comment'), resourceType: 'mock-comment', resourceId: comment.id, projectId, summary };
}

function toView(row: MockCommentRecord, replies: CommentView[] = []): CommentView {
  const deleted = row.deletedAt !== null;
  return {
    id: row.id,
    mockId: row.mockId,
    version: row.version,
    parentId: row.parentId,
    author: { type: row.authorType as CommentActor['type'], id: row.authorId },
    body: deleted ? '' : row.body,
    anchor: deleted ? null : row.anchor,
    resolvedAt: row.resolvedAt,
    resolvedBy: row.resolvedById === null ? null : { type: row.resolvedByType as CommentActor['type'], id: row.resolvedById },
    sentAt: row.sentAt,
    pendingSend: row.pendingSendId !== null && row.sentAt === null,
    createdAt: row.createdAt,
    editedAt: row.editedAt,
    deleted,
    replies,
  };
}

function toThreadView(thread: MockCommentWithReplies): CommentView {
  return toView(thread, thread.replies.map((reply) => toView(reply)));
}

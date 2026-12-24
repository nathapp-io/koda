/**
 * The `MockComment` repository contract. A comment is top-level (on one version of a mock) or a reply to a
 * top-level comment. Deleting is soft: the row stays.
 *
 * `MOCK_COMMENT_REPOSITORY` is provided by `MocksModule` only and never exported: other modules go through
 * `MockCommentsService`.
 */
import type { MockAnchor } from './mock-comment-rules';

export const MOCK_COMMENT_REPOSITORY = Symbol('MOCK_COMMENT_REPOSITORY');

export interface MockCommentRecord {
  id: string;
  mockId: string;
  version: number;
  parentId: string | null;
  /** USER | AGENT | ASSISTANT; `resolvedByType` takes the same values. */
  authorType: string;
  authorId: string;
  body: string;
  anchor: MockAnchor | null;
  resolvedAt: Date | null;
  resolvedByType: string | null;
  resolvedById: string | null;
  sentAt: Date | null;
  /** The client message id of a held send that carries the comment. */
  pendingSendId: string | null;
  /** How often the comment has returned to unsent, or a person has changed it (an edit, a reply or a reopen). */
  sendSeq: number;
  /** The last person who replied to, edited or reopened this comment; kept after it is sent. Null if nobody did. */
  lastActorType: string | null;
  lastActorId: string | null;
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
}

/** A comment as a send read it: its mark applies only while `sendSeq` is still this one. */
export type CommentRead = Pick<MockCommentRecord, 'id' | 'sendSeq'>;

/** A top-level comment with its replies that are not deleted, oldest first. */
export type MockCommentWithReplies = MockCommentRecord & { replies: readonly MockCommentRecord[] };

export type NewMockComment = Pick<
  MockCommentRecord,
  'mockId' | 'version' | 'parentId' | 'authorType' | 'authorId' | 'body' | 'anchor'
>;

/** One person or agent, by both columns: an `ASSISTANT` row carries a person's id and is not that person's. */
export type MockCommentAuthor = { type: string; id: string };

export type MockCommentChanges = Partial<
  Pick<
    MockCommentRecord,
    | 'body' | 'editedAt' | 'deletedAt' | 'resolvedAt' | 'resolvedByType' | 'resolvedById' | 'pendingSendId'
    | 'lastActorType' | 'lastActorId'
  >
>;

/** An "open" comment is top-level, not deleted and not resolved. */
export interface MockCommentRepository {
  create(row: NewMockComment): Promise<MockCommentRecord>;
  update(commentId: string, changes: MockCommentChanges): Promise<MockCommentRecord>;
  findById(commentId: string): Promise<MockCommentRecord | null>;
  /** The replies that are not deleted, oldest first. */
  findReplies(commentId: string): Promise<MockCommentRecord[]>;
  /** The top-level comments of the mock, oldest first; a deleted one only while it has a reply that is not. */
  listThreads(mockId: string): Promise<MockCommentWithReplies[]>;
  /** The comments of the mock that are not deleted, replies included. */
  countLive(mockId: string): Promise<number>;
  /** One row per open comment of those mocks that belong to the project. */
  findOpen(projectId: string | null, mockIds: readonly string[]): Promise<{ mockId: string; sentAt: Date | null }[]>;
  /** The open comments not yet sent, oldest first; with `by`, only those `by` wrote or was the last to act on. */
  listOpenUnsent(mockId: string, limit: number, by?: MockCommentAuthor): Promise<MockCommentWithReplies[]>;
  /** Records the held send on those not sent and unchanged since they were read, in one statement. */
  markPending(read: readonly CommentRead[], sendId: string): Promise<void>;
  /** Marks the unsent comments of that thread's mocks that wait on the send, and answers how many that was. */
  markDelivered(message: { threadId: string; messageId: string; clientMessageId: string }, at: Date): Promise<number>;
  /**
   * Marks those not marked before and unchanged since they were read, in one statement, and answers how many of
   * them are now sent as this message: the ones it marked and the ones already marked with the same id.
   */
  markSent(read: readonly CommentRead[], messageId: string, at: Date): Promise<number>;
  /**
   * Returns a top-level comment that is sent or held to unsent and counts that in `sendSeq`, in one statement.
   * Any other comment is left as it is.
   */
  returnToUnsent(commentId: string): Promise<void>;
  /** How many of those comments have changed since they were read, so that a mark no longer applies to them. */
  countChanged(read: readonly CommentRead[]): Promise<number>;
  /**
   * For a person's edit, reply or reopen: takes every mark off a top-level comment and counts the change in `sendSeq`,
   * whatever its state, in one statement, so that a send which read it before cannot mark it. A reply is left as
   * it is.
   */
  returnChanged(commentId: string): Promise<void>;
  /** Unmarks the comments sent as any of those messages, counts it in their `sendSeq`, and answers how many. */
  unmarkForMessages(messageIds: readonly string[]): Promise<number>;
  /** The version numbers that carry an open comment. */
  findProtectedVersions(mockId: string): Promise<number[]>;
  /** Display names of those users and agents, one read of each; an id that names neither is absent. */
  findPrincipalNames(ids: readonly string[]): Promise<Map<string, string>>;
}

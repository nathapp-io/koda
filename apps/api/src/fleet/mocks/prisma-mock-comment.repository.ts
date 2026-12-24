import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { readPrincipalNames } from '../../common/utils/event-labels';
import type { MockComment as MockCommentRow, PrismaClient } from '../../generated/prisma/client';
import type { MockAnchor } from './mock-comment-rules';
import type {
  MockCommentAuthor,
  MockCommentChanges,
  MockCommentRecord,
  MockCommentRepository,
  MockCommentWithReplies,
  NewMockComment,
} from './mock-comment.repository';

const OLDEST_FIRST = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];
const WITH_REPLIES = { replies: { where: { deletedAt: null }, orderBy: OLDEST_FIRST } };
/** What makes a comment "open". */
export const OPEN = { parentId: null, deletedAt: null, resolvedAt: null };
const UNSENT_AGAIN = { sentAt: null, sentMessageId: null, pendingSendId: null, sendSeq: { increment: 1 } };
/** What a comment that is sent no longer carries: the held send it waited for, and who had returned it. */
const SETTLED = { pendingSendId: null, unsentByType: null, unsentById: null };

/** The `MockComment` table. Every statement joins the caller's `txManager.run` transaction. */
@Injectable()
export class PrismaMockCommentRepository implements MockCommentRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  /** Transaction-scoped inside txManager.run (nestjs-prisma ALS proxy). */
  private get db() {
    return this.prisma.client;
  }

  async create({ anchor, ...row }: NewMockComment): Promise<MockCommentRecord> {
    // An omitted `anchor` is stored as SQL NULL.
    return toComment(await this.db.mockComment.create({ data: { ...row, anchor: anchor ?? undefined } }));
  }

  async update(commentId: string, changes: MockCommentChanges): Promise<MockCommentRecord> {
    return toComment(await this.db.mockComment.update({ where: { id: commentId }, data: { ...changes } }));
  }

  async findById(commentId: string): Promise<MockCommentRecord | null> {
    const row = await this.db.mockComment.findUnique({ where: { id: commentId } });
    return row === null ? null : toComment(row);
  }

  async findReplies(commentId: string): Promise<MockCommentRecord[]> {
    const rows = await this.db.mockComment.findMany({ where: { parentId: commentId, deletedAt: null }, orderBy: OLDEST_FIRST });
    return rows.map(toComment);
  }

  async listThreads(mockId: string): Promise<MockCommentWithReplies[]> {
    const rows = await this.db.mockComment.findMany({
      where: { mockId, parentId: null, OR: [{ deletedAt: null }, { replies: { some: { deletedAt: null } } }] },
      include: WITH_REPLIES,
      orderBy: OLDEST_FIRST,
    });
    return rows.map(toThread);
  }

  async countLive(mockId: string): Promise<number> {
    return this.db.mockComment.count({ where: { mockId, deletedAt: null } });
  }

  async findOpen(projectId: string, mockIds: readonly string[]): Promise<{ mockId: string; sentAt: Date | null }[]> {
    return this.db.mockComment.findMany({
      where: { ...OPEN, mockId: { in: [...mockIds] }, mock: { projectId } },
      select: { mockId: true, sentAt: true },
    });
  }

  async listOpenUnsent(mockId: string, limit: number, by?: MockCommentAuthor): Promise<MockCommentWithReplies[]> {
    const theirs = by && [{ authorType: by.type, authorId: by.id }, { unsentByType: by.type, unsentById: by.id }];
    const rows = await this.db.mockComment.findMany({
      where: { ...OPEN, mockId, sentAt: null, ...(theirs && { OR: theirs }) },
      include: WITH_REPLIES,
      orderBy: OLDEST_FIRST,
      take: limit,
    });
    return rows.map(toThread);
  }

  async markPending(commentIds: readonly string[], sendId: string): Promise<void> {
    await this.db.mockComment.updateMany({
      where: { id: { in: [...commentIds] }, sentAt: null },
      data: { pendingSendId: sendId },
    });
  }

  async markDelivered(
    { threadId, messageId, clientMessageId }: { threadId: string; messageId: string; clientMessageId: string },
    at: Date,
  ): Promise<number> {
    // A client message id is unique per thread only, so the mock's thread is part of the match.
    const { count } = await this.db.mockComment.updateMany({
      where: { pendingSendId: clientMessageId, sentAt: null, mock: { threadId } },
      data: { sentAt: at, sentMessageId: messageId, ...SETTLED },
    });
    return count;
  }

  async markSent(commentIds: readonly string[], messageId: string, at: Date): Promise<number> {
    await this.db.mockComment.updateMany({
      where: { id: { in: [...commentIds] }, sentAt: null },
      data: { sentAt: at, sentMessageId: messageId, ...SETTLED },
    });
    // Creating the message may have marked them already (a held send of the same text), so count by message.
    return this.db.mockComment.count({ where: { id: { in: [...commentIds] }, sentMessageId: messageId } });
  }

  async returnToUnsent(commentId: string, by: MockCommentAuthor): Promise<void> {
    await this.db.mockComment.updateMany({
      where: { id: commentId, parentId: null, OR: [{ sentAt: { not: null } }, { pendingSendId: { not: null } }] },
      data: { ...UNSENT_AGAIN, unsentByType: by.type, unsentById: by.id },
    });
  }

  async unmarkForMessages(messageIds: readonly string[]): Promise<number> {
    if (messageIds.length === 0) return 0;
    const { count } = await this.db.mockComment.updateMany({
      where: { sentMessageId: { in: [...messageIds] } },
      data: UNSENT_AGAIN,
    });
    return count;
  }

  async findProtectedVersions(mockId: string): Promise<number[]> {
    const rows = await this.db.mockComment.findMany({
      where: { ...OPEN, mockId },
      select: { version: true },
      distinct: ['version'],
    });
    return rows.map((row) => row.version);
  }

  async findPrincipalNames(ids: readonly string[]): Promise<Map<string, string>> {
    return readPrincipalNames(this.db, ids);
  }
}

function toComment(row: MockCommentRow): MockCommentRecord {
  return {
    id: row.id,
    mockId: row.mockId,
    version: row.version,
    parentId: row.parentId,
    authorType: row.authorType,
    authorId: row.authorId,
    body: row.body,
    // Written only from `parseAnchor`'s result.
    anchor: row.anchor as MockAnchor | null,
    resolvedAt: row.resolvedAt,
    resolvedByType: row.resolvedByType,
    resolvedById: row.resolvedById,
    sentAt: row.sentAt,
    pendingSendId: row.pendingSendId,
    sendSeq: row.sendSeq,
    unsentByType: row.unsentByType,
    unsentById: row.unsentById,
    createdAt: row.createdAt,
    editedAt: row.editedAt,
    deletedAt: row.deletedAt,
  };
}

function toThread(row: MockCommentRow & { replies: MockCommentRow[] }): MockCommentWithReplies {
  return { ...toComment(row), replies: row.replies.map(toComment) };
}

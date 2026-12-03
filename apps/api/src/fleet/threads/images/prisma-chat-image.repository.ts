import { Inject, Injectable } from '@nestjs/common';
import { PrismaService, type PrismaModelDelegate } from '@nathapp/nestjs-prisma';
import { AbstractPrismaRepository } from '@nathapp/nestjs-prisma';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import type { ChatImage as ChatImageRow, PrismaClient } from '../../../generated/prisma/client';
import type { ChatImage, ChatImageRepository, NewChatImage } from './chat-image.repository';

/** The keyset cursor both retention scans share: strictly after the previous page's last id. */
const afterIdWhere = (afterId: string | null): { id?: { gt: string } } =>
  afterId === null ? {} : { id: { gt: afterId } };

/**
 * thread-images US-003: the `ChatImage` table.
 *
 * Extends `AbstractPrismaRepository` for the shared `findById` / transaction wiring, and reads the
 * client directly for the scoped queries (the same escape hatch the other fleet repositories use).
 * Every write goes through the transparent transaction proxy, so a caller inside `txManager.run`
 * keeps its image write in that transaction.
 */
@Injectable()
export class PrismaChatImageRepository
  extends AbstractPrismaRepository<ChatImage, ChatImageRow, string>
  implements ChatImageRepository
{
  constructor(
    @Inject(TRANSACTION_MANAGER) tx: ITransactionManager,
    private readonly prisma: PrismaService<PrismaClient>,
  ) {
    super(tx);
  }

  /** Transaction-scoped inside txManager.run (nestjs-prisma ALS proxy). */
  private get db() {
    return this.prisma.client;
  }

  protected modelDelegate(client: unknown): PrismaModelDelegate<ChatImageRow, string> {
    return (client as Record<string, unknown>).chatImage as PrismaModelDelegate<ChatImageRow, string>;
  }

  protected toDomain(row: ChatImageRow): ChatImage {
    return {
      id: row.id,
      uploaderId: row.uploaderId,
      projectId: row.projectId,
      threadId: row.threadId,
      messageId: row.messageId,
      position: row.position,
      mime: row.mime,
      sizeBytes: row.sizeBytes,
      sha256: row.sha256,
      width: row.width,
      height: row.height,
      storageKey: row.storageKey,
      createdAt: row.createdAt,
      attachedAt: row.attachedAt,
      expiredAt: row.expiredAt,
    };
  }

  /** An upload's columns only: the attach columns and `createdAt` keep their defaults. */
  protected toPersistenceCreate(row: NewChatImage) {
    return {
      id: row.id,
      uploaderId: row.uploaderId,
      projectId: row.projectId,
      mime: row.mime,
      sizeBytes: row.sizeBytes,
      sha256: row.sha256,
      width: row.width,
      height: row.height,
      storageKey: row.storageKey,
    };
  }

  protected toPersistenceUpdate(patch: Partial<ChatImage>) {
    const data: Record<string, unknown> = {};
    for (const [column, value] of Object.entries(patch)) {
      if (value !== undefined) data[column] = value;
    }
    return data;
  }

  async create(row: NewChatImage): Promise<ChatImage> {
    const created = await this.db.chatImage.create({ data: this.toPersistenceCreate(row) });
    return this.toDomain(created);
  }

  async countUnattached(uploaderId: string): Promise<number> {
    return this.db.chatImage.count({ where: { uploaderId, attachedAt: null } });
  }

  /**
   * Scoped through the attached message's thread, not the stored `threadId` column: the two are
   * independent columns and nothing keeps them in agreement, so a stale `threadId` must never hand
   * another thread's image to this one. An expired image is still answered — the read path decides 410.
   */
  async findAttachedForThread(threadId: string, imageId: string): Promise<ChatImage | null> {
    const row = await this.db.chatImage.findFirst({
      where: { id: imageId, attachedAt: { not: null }, message: { threadId } },
    });
    return row === null ? null : this.toDomain(row);
  }

  /**
   * The job's thread is the thread of the message the image is attached to, so the image of another
   * thread's message never answers — the runner read (US-009) refuses with 404 on null.
   */
  async findAttachedForJob(jobId: string, imageId: string): Promise<ChatImage | null> {
    const row = await this.db.chatImage.findFirst({
      where: {
        id: imageId,
        attachedAt: { not: null },
        message: { thread: { jobs: { some: { id: jobId } } } },
      },
    });
    return row === null ? null : this.toDomain(row);
  }

  async findExpirable(before: Date, afterId: string | null, limit: number): Promise<ChatImage[]> {
    const rows = await this.db.chatImage.findMany({
      // A comparison never matches NULL, so this also excludes every unattached image.
      where: { attachedAt: { lt: before }, expiredAt: null, ...afterIdWhere(afterId) },
      orderBy: { id: 'asc' },
      take: limit,
    });
    return rows.map((row) => this.toDomain(row));
  }

  /**
   * `updateMany`, not `update`: a row that vanished between the batch read and this write must not
   * fail the nightly pass, and every expired row answers the same either way.
   */
  async markExpired(id: string, at: Date): Promise<void> {
    await this.db.chatImage.updateMany({ where: { id }, data: { expiredAt: at } });
  }

  async findStaleUnattached(before: Date, afterId: string | null, limit: number): Promise<ChatImage[]> {
    const rows = await this.db.chatImage.findMany({
      where: { attachedAt: null, createdAt: { lt: before }, ...afterIdWhere(afterId) },
      orderBy: { id: 'asc' },
      take: limit,
    });
    return rows.map((row) => this.toDomain(row));
  }

  async deleteIfUnattached(id: string): Promise<boolean> {
    const { count } = await this.db.chatImage.deleteMany({ where: { id, attachedAt: null } });
    return count > 0;
  }

  async deleteUnattachedOwned(id: string, uploaderId: string, projectId: string | null): Promise<ChatImage | null> {
    const where = { id, uploaderId, projectId, attachedAt: null };
    const row = await this.db.chatImage.findFirst({ where });
    if (row === null) return null;
    const { count } = await this.db.chatImage.deleteMany({ where });
    return count > 0 ? this.toDomain(row) : null;
  }
}

import { Inject, Injectable } from '@nestjs/common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Prisma, PrismaClient, TelegramLink as TelegramLinkModel } from '../generated/prisma/client';
import {
  ITelegramLinkRepository,
  TelegramCodeInput,
  TelegramConnectInput,
  TelegramLinkRecord,
  TelegramLinkSettingsUpdate,
  TelegramOwedBlock,
  TelegramTakenCode,
} from './domain/telegram.domain';

/**
 * operator-telegram US-002: module-private persistence for `TelegramLink` and `TelegramLinkCode`.
 *
 * Every method is a filtered write rather than one record's CRUD, so this is a deliberate exception to
 * `AbstractPrismaRepository`, as `EmailScheduleRepository` is.
 */
@Injectable()
export class PrismaTelegramLinkRepository implements ITelegramLinkRepository {
  constructor(
    private readonly prisma: PrismaService<PrismaClient>,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  async find(userId: string): Promise<TelegramLinkRecord | null> {
    const model = await this.prisma.client.telegramLink.findUnique({ where: { userId } });
    return model === null ? null : this.toRecord(model);
  }

  /**
   * operator-telegram US-008: the link under `FOR UPDATE`, so a settings change reads, computes and
   * writes the digest schedule with no other change of the same link in between. Must run inside a
   * transaction: the lock lasts until it commits.
   */
  async lock(userId: string): Promise<TelegramLinkRecord | null> {
    const rows = await this.prisma.client.$queryRaw<Array<{ userId: string }>>(
      Prisma.sql`SELECT "userId" FROM "TelegramLink" WHERE "userId" = ${userId} FOR UPDATE`,
    );
    if (rows.length === 0) return null;
    const model = await this.prisma.client.telegramLink.findUnique({ where: { userId } });
    return model === null ? null : this.toRecord(model);
  }

  async connectedUserIds(userIds: readonly string[]): Promise<ReadonlySet<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await this.prisma.client.telegramLink.findMany({
      where: { userId: { in: [...userIds] }, blockedAt: null },
      select: { userId: true },
    });
    return new Set(rows.map((row) => row.userId));
  }

  async saveCode(input: TelegramCodeInput): Promise<void> {
    // `userId` is the key, so the upsert replaces the user's earlier code, hash and all: the earlier
    // code can no longer be taken.
    await this.prisma.client.telegramLinkCode.upsert({
      where: { userId: input.userId },
      create: {
        userId: input.userId,
        codeHash: input.codeHash,
        timezone: input.timezone,
        expiresAt: input.expiresAt,
      },
      update: { codeHash: input.codeHash, timezone: input.timezone, expiresAt: input.expiresAt },
    });
  }

  async pendingCode(userId: string, now: Date): Promise<Date | null> {
    const row = await this.prisma.client.telegramLinkCode.findUnique({
      where: { userId },
      select: { expiresAt: true },
    });
    if (row === null || row.expiresAt.getTime() <= now.getTime()) return null;
    return row.expiresAt;
  }

  async hasPendingCode(now: Date): Promise<boolean> {
    const row = await this.prisma.client.telegramLinkCode.findFirst({
      where: { expiresAt: { gt: now } },
      select: { userId: true },
    });
    return row !== null;
  }

  /**
   * `deleteMany` is what makes the answer exclusive: `codeHash` is unique, so exactly one delete of a
   * live row counts 1, and every other caller — a concurrent one, or one that comes later — counts 0.
   */
  async takeCode(codeHash: string, now: Date): Promise<TelegramTakenCode | null> {
    const row = await this.prisma.client.telegramLinkCode.findFirst({
      where: { codeHash, expiresAt: { gt: now } },
      select: { userId: true, timezone: true },
    });
    if (row === null) return null;
    const deleted = await this.prisma.client.telegramLinkCode.deleteMany({
      where: { userId: row.userId, codeHash },
    });
    return deleted.count === 1 ? { userId: row.userId, timezone: row.timezone } : null;
  }

  /**
   * One statement, so the `digestEnabled` of the row this writes is read by the same statement that
   * writes: a settings change that turns the digest off while a connect is in flight cannot leave a
   * `digestNextAt` behind, and one that turns it on cannot have its next time cleared.
   */
  async connect(input: TelegramConnectInput): Promise<void> {
    // `timestamp(3)` columns take the ISO form cast as text: the offset is not applied, so the stored
    // value is the UTC instant whatever time zone the process runs in.
    const linkedAt = input.now.toISOString();
    const digestNextAt = input.digestNextAt.toISOString();
    await this.prisma.client.$executeRaw(Prisma.sql`
      INSERT INTO "TelegramLink" ("userId", "chatId", "chatName", "linkedAt", "blockedAt", "timezone", "digestNextAt")
      VALUES (
        ${input.userId}, ${input.chatId}, ${input.chatName}, CAST(${linkedAt} AS timestamp(3)),
        NULL, ${input.timezone}, CAST(${digestNextAt} AS timestamp(3))
      )
      ON CONFLICT ("userId") DO UPDATE SET
        "chatId" = EXCLUDED."chatId",
        "chatName" = EXCLUDED."chatName",
        "linkedAt" = EXCLUDED."linkedAt",
        "blockedAt" = NULL,
        "timezone" = EXCLUDED."timezone",
        "digestNextAt" = CASE WHEN "TelegramLink"."digestEnabled" THEN EXCLUDED."digestNextAt" ELSE NULL END`);
  }

  /**
   * Deletes the code first and the link after it, in one transaction — the order `connectChat` takes
   * (the code, then the link). A connect that has taken the code but not yet inserted the first link
   * makes the code delete wait for it to commit, and the link delete that follows then finds the link
   * it wrote, so a disconnect answered 204 cannot leave a freshly connected chat behind. Two
   * concurrent deletes run in that order too, so neither waits on a lock the other holds.
   */
  async disconnect(userId: string): Promise<boolean> {
    return this.txManager.run(async () => {
      const codes = await this.prisma.client.telegramLinkCode.deleteMany({ where: { userId } });
      const links = await this.prisma.client.telegramLink.deleteMany({ where: { userId } });
      return codes.count + links.count > 0;
    });
  }

  /**
   * Blocks the link of a chat Telegram refused. `linkedAt`, when given, is part of the `WHERE`: a block
   * owed for a connection the user has replaced — another chat, or the same chat connected again —
   * changes no row instead of blocking the fresh connection.
   */
  async block(userId: string, chatId: string, now: Date, linkedAt?: Date): Promise<boolean> {
    const updated = await this.prisma.client.telegramLink.updateMany({
      where: { userId, chatId, ...(linkedAt === undefined ? {} : { linkedAt }) },
      data: { blockedAt: now },
    });
    return updated.count > 0;
  }

  /**
   * operator-telegram US-007: the durable half of a block that could not be written yet, so a restart of
   * the API still knows the chat is refused. `userId` is the key, so a second refusal replaces the
   * user's earlier obligation.
   */
  async oweBlock(obligation: TelegramOwedBlock): Promise<void> {
    await this.prisma.client.telegramBlockObligation.upsert({
      where: { userId: obligation.userId },
      create: {
        userId: obligation.userId,
        chatId: obligation.chatId,
        linkedAt: obligation.linkedAt,
      },
      update: { chatId: obligation.chatId, linkedAt: obligation.linkedAt },
    });
  }

  async owedBlocks(limit: number, afterUserId?: string): Promise<TelegramOwedBlock[]> {
    const rows = await this.prisma.client.telegramBlockObligation.findMany({
      where: afterUserId === undefined ? {} : { userId: { gt: afterUserId } },
      orderBy: { userId: 'asc' },
      take: limit,
    });
    return rows.map((row) => ({ userId: row.userId, chatId: row.chatId, linkedAt: row.linkedAt }));
  }

  async owedBlock(userId: string): Promise<TelegramOwedBlock | null> {
    const row = await this.prisma.client.telegramBlockObligation.findUnique({ where: { userId } });
    return row === null ? null : { userId: row.userId, chatId: row.chatId, linkedAt: row.linkedAt };
  }

  async clearOwedBlock(obligation: TelegramOwedBlock): Promise<boolean> {
    const cleared = await this.prisma.client.telegramBlockObligation.deleteMany({
      where: { userId: obligation.userId, chatId: obligation.chatId, linkedAt: obligation.linkedAt },
    });
    return cleared.count > 0;
  }

  /**
   * operator-telegram US-008: writes the settings of a link that still exists. `updateMany` answers
   * how many rows it changed instead of throwing for a link a concurrent disconnect already removed.
   */
  async updateSettings(input: TelegramLinkSettingsUpdate): Promise<boolean> {
    const { userId, ...data } = input;
    const updated = await this.prisma.client.telegramLink.updateMany({ where: { userId }, data });
    return updated.count > 0;
  }

  /**
   * operator-telegram US-008: the links a digest is due for — unblocked, digest on, next time at or
   * before `now` — oldest next time first, at most `limit` in one call.
   */
  async dueDigests(now: Date, limit: number): Promise<TelegramLinkRecord[]> {
    const rows = await this.prisma.client.telegramLink.findMany({
      where: { blockedAt: null, digestEnabled: true, digestNextAt: { lte: now } },
      orderBy: [{ digestNextAt: 'asc' }, { userId: 'asc' }],
      take: limit,
    });
    return rows.map((row) => this.toRecord(row));
  }

  /**
   * operator-telegram US-008: the guarded move. The `digestNextAt` that was read is part of the
   * `WHERE`, so a second tick that read the same link changes no row and adds no second digest.
   */
  async moveDigest(input: { userId: string; expectedNextAt: Date; nextNextAt: Date; now: Date }): Promise<boolean> {
    const moved = await this.prisma.client.telegramLink.updateMany({
      where: {
        userId: input.userId,
        blockedAt: null,
        digestEnabled: true,
        digestNextAt: input.expectedNextAt,
      },
      data: { digestNextAt: input.nextNextAt, digestLastAt: input.now },
    });
    return moved.count === 1;
  }

  private toRecord(model: TelegramLinkModel): TelegramLinkRecord {
    return {
      userId: model.userId,
      chatId: model.chatId,
      chatName: model.chatName,
      linkedAt: model.linkedAt,
      blockedAt: model.blockedAt,
      minimalText: model.minimalText,
      digestEnabled: model.digestEnabled,
      digestTime: model.digestTime,
      timezone: model.timezone,
      digestNextAt: model.digestNextAt,
      digestLastAt: model.digestLastAt,
    };
  }
}

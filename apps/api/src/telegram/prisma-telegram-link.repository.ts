import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Prisma, PrismaClient, TelegramLink as TelegramLinkModel } from '../generated/prisma/client';
import {
  ITelegramLinkRepository,
  TelegramCodeInput,
  TelegramConnectInput,
  TelegramLinkRecord,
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
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  async find(userId: string): Promise<TelegramLinkRecord | null> {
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

  async disconnect(userId: string): Promise<boolean> {
    // Two filtered deletes rather than one transaction: a failure between them leaves at most a code
    // whose chat is already gone, which the next connect takes like any other.
    const [links, codes] = await Promise.all([
      this.prisma.client.telegramLink.deleteMany({ where: { userId } }),
      this.prisma.client.telegramLinkCode.deleteMany({ where: { userId } }),
    ]);
    return links.count + codes.count > 0;
  }

  async block(userId: string, chatId: string, now: Date): Promise<boolean> {
    const updated = await this.prisma.client.telegramLink.updateMany({
      where: { userId, chatId },
      data: { blockedAt: now },
    });
    return updated.count > 0;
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

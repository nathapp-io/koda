import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { PrismaClient, TelegramLink as TelegramLinkModel } from '../generated/prisma/client';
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

  async connect(input: TelegramConnectInput): Promise<void> {
    // Which `digestNextAt` an existing link takes depends on its own switch, so the read comes first:
    // a link whose digest is on moves to the new time, one whose digest is off holds null.
    const existing = await this.prisma.client.telegramLink.findUnique({
      where: { userId: input.userId },
      select: { digestEnabled: true },
    });
    const chat = {
      chatId: input.chatId,
      chatName: input.chatName,
      timezone: input.timezone,
      linkedAt: input.now,
      blockedAt: null,
    };
    await this.prisma.client.telegramLink.upsert({
      where: { userId: input.userId },
      // A new link takes the column defaults: minimalText false, digestEnabled true, digestTime '08:00'.
      create: { userId: input.userId, ...chat, digestNextAt: input.digestNextAt },
      // An existing link keeps its settings; only the chat, the zone and the cleared block move.
      update: { ...chat, digestNextAt: existing?.digestEnabled === false ? null : input.digestNextAt },
    });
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

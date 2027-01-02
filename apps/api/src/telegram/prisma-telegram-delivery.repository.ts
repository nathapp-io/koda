import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Prisma, PrismaClient, TelegramDelivery as TelegramDeliveryModel } from '../generated/prisma/client';
import {
  ITelegramDeliveryRepository,
  NewTelegramDigest,
  NewTelegramNotification,
  TELEGRAM_LAST_ERROR_MAX,
  TELEGRAM_LOCK_MS,
  TelegramDeliveryContent,
  TelegramDeliveryEnd,
  TelegramDeliveryKind,
  TelegramDeliveryRow,
} from './domain/telegram.domain';
import type { NotificationCategory } from '../notifications/notification.types';

/**
 * operator-telegram US-002: module-private persistence for `TelegramDelivery`.
 *
 * `claimDue` is one SQL statement using `FOR UPDATE SKIP LOCKED` (Prisma has no SKIP LOCKED), so two
 * concurrent claims never hand out the same row — the same shape as `EmailScheduleRepository`.
 */
@Injectable()
export class PrismaTelegramDeliveryRepository implements ITelegramDeliveryRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  /**
   * One row per notification; the unique `notificationId` makes a redelivery of the outbox a no-op,
   * as it does on the e-mail schedule.
   */
  async queueNotifications(rows: ReadonlyArray<NewTelegramNotification>): Promise<void> {
    if (rows.length === 0) return;
    await this.prisma.client.telegramDelivery.createMany({
      data: rows.map((row) => ({
        kind: 'NOTIFICATION' satisfies TelegramDeliveryKind,
        notificationId: row.notificationId,
        userId: row.userId,
        dueAt: row.dueAt,
      })),
      skipDuplicates: true,
    });
  }

  /**
   * operator-telegram US-008: one `DIGEST` row due now for a user's period. A digest has no
   * notification id, so it has no uniqueness to skip a repeat: the caller's guarded move of the link
   * is what keeps two ticks from adding two rows.
   */
  async queueDigest(row: NewTelegramDigest): Promise<void> {
    await this.prisma.client.telegramDelivery.create({
      data: {
        userId: row.userId,
        kind: 'DIGEST' satisfies TelegramDeliveryKind,
        periodStart: row.periodStart,
        periodEnd: row.periodEnd,
        dueAt: row.dueAt,
        // `createdAt` is the scheduler's `now` the way `dueAt` is, so the 30-day retention of the same
        // transaction is measured against the same clock as the row it just wrote.
        createdAt: row.dueAt,
      },
    });
  }

  async dropWaitingDigests(userId: string): Promise<Date | null> {
    // One statement: a row the dispatcher claims at the same moment is either gone or not touched at all.
    const rows = await this.prisma.client.$queryRaw<Array<{ periodStart: Date | null }>>(Prisma.sql`
      DELETE FROM "TelegramDelivery"
      WHERE "userId" = ${userId} AND "kind" = 'DIGEST' AND "status" = 'PENDING'
      RETURNING "periodStart"`);
    const starts = rows.flatMap((row) => (row.periodStart === null ? [] : [row.periodStart.getTime()]));
    return starts.length === 0 ? null : new Date(Math.min(...starts));
  }

  /** operator-telegram US-008: keeps the last 30 days of a user's digests and deletes the rest. */
  async deleteOldDigests(userId: string, before: Date): Promise<number> {
    const deleted = await this.prisma.client.telegramDelivery.deleteMany({
      where: { userId, kind: 'DIGEST', createdAt: { lt: before } },
    });
    return deleted.count;
  }

  /**
   * Of the given kinds, the due `PENDING` rows and the `SENDING` rows whose lock ran out, oldest `dueAt`
   * first. Each claimed row becomes `SENDING` under a fresh lock of two minutes, one attempt further on.
   */
  async claimDue(
    now: Date,
    limit: number,
    kinds: ReadonlyArray<TelegramDeliveryKind>,
  ): Promise<TelegramDeliveryRow[]> {
    if (kinds.length === 0 || limit <= 0) return [];
    const lockedUntil = new Date(now.getTime() + TELEGRAM_LOCK_MS);
    // The CTE picks the rows once; an `IN (SELECT ... LIMIT)` subquery can be re-run per outer row and
    // claim more than the limit (see PrismaOutboxStore.claimBatch).
    const rows = await this.prisma.client.$queryRaw<TelegramDeliveryModel[]>(Prisma.sql`
      WITH due AS MATERIALIZED (
        SELECT "id" FROM "TelegramDelivery"
        WHERE "kind" IN (${Prisma.join(kinds)})
          AND (("status" = 'PENDING' AND "dueAt" <= ${now})
            OR ("status" = 'SENDING' AND "lockedUntil" < ${now}))
        ORDER BY "dueAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "TelegramDelivery" AS d
      SET "status" = 'SENDING', "lockedUntil" = ${lockedUntil}, "attempts" = d."attempts" + 1
      FROM due
      WHERE d."id" = due."id"
      RETURNING d.*`);
    // RETURNING order is unspecified.
    return [...rows].sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime()).map((row) => this.toRow(row));
  }

  /**
   * operator-telegram US-007: what the dispatcher needs of a row — whether its user may be told
   * anything, and the notification a `NOTIFICATION` row is for. A missing user counts as disabled, so
   * the dispatcher skips the row instead of sending it; a `DIGEST` row has no notification.
   */
  async content(row: TelegramDeliveryRow): Promise<TelegramDeliveryContent> {
    const [user, notification] = await Promise.all([
      this.prisma.client.user.findUnique({ where: { id: row.userId }, select: { disabled: true } }),
      row.kind === 'NOTIFICATION' && row.notificationId !== null
        ? this.prisma.client.notification.findUnique({
          where: { id: row.notificationId },
          select: { projectId: true, category: true, title: true, body: true, link: true, readAt: true },
        })
        : Promise.resolve(null),
    ]);

    return {
      userDisabled: user === null || user.disabled,
      notification: notification === null
        ? null
        : {
          projectId: notification.projectId,
          category: notification.category as NotificationCategory,
          title: notification.title,
          body: notification.body,
          link: notification.link,
          readAt: notification.readAt,
        },
    };
  }

  /** How a claimed message ended: sent, refused, or failed with the reason it gives. */
  async settle(id: string, end: TelegramDeliveryEnd, now: Date): Promise<void> {
    if (end.status === 'SENT') {
      await this.prisma.client.telegramDelivery.update({
        where: { id },
        data: { status: 'SENT', sentAt: now, lockedUntil: null, lastError: null },
      });
      return;
    }
    if (end.status === 'SKIPPED') {
      await this.prisma.client.telegramDelivery.update({
        where: { id },
        data: { status: 'SKIPPED', skipReason: end.reason ?? null, lockedUntil: null },
      });
      return;
    }
    await this.prisma.client.telegramDelivery.update({
      where: { id },
      data: { status: 'FAILED', lastError: this.cap(end.reason), lockedUntil: null },
    });
  }

  /** Returns the message to PENDING with the next attempt; `lastError` is capped at 500 characters (AC-13). */
  async retryAt(id: string, dueAt: Date, error: string): Promise<void> {
    await this.prisma.client.telegramDelivery.update({
      where: { id },
      data: { status: 'PENDING', dueAt, lastError: this.cap(error), lockedUntil: null },
    });
  }

  /** `retryAt` without the attempt `claimDue` counted, so an outage of the bot itself never fails a message. */
  async release(id: string, dueAt: Date, error: string): Promise<void> {
    await this.prisma.client.telegramDelivery.update({
      where: { id },
      data: { status: 'PENDING', dueAt, lastError: this.cap(error), lockedUntil: null, attempts: { decrement: 1 } },
    });
  }

  private cap(error: string | undefined): string | null {
    return error === undefined ? null : error.slice(0, TELEGRAM_LAST_ERROR_MAX);
  }

  private toRow(model: TelegramDeliveryModel): TelegramDeliveryRow {
    return {
      id: model.id,
      userId: model.userId,
      kind: model.kind as TelegramDeliveryKind,
      notificationId: model.notificationId,
      periodStart: model.periodStart,
      periodEnd: model.periodEnd,
      status: model.status as TelegramDeliveryRow['status'],
      skipReason: model.skipReason,
      attempts: model.attempts,
      dueAt: model.dueAt,
      lockedUntil: model.lockedUntil,
      lastError: model.lastError,
      sentAt: model.sentAt,
      createdAt: model.createdAt,
    };
  }
}

import { Inject, Injectable, Logger } from '@nestjs/common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import {
  ITelegramDeliveryRepository,
  ITelegramLinkRepository,
  TELEGRAM_DELIVERY_REPOSITORY,
  TELEGRAM_LINK_REPOSITORY,
  TelegramLinkRecord,
} from './domain/telegram.domain';
import { nextDigestAt } from './next-digest-at';

/** US-008: due links handled in one call, oldest first (spec §Digest settings and time). */
const DUE_LIMIT = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
/** US-008: a digest never covers more than 7 days, however long koda was down. */
const MAX_PERIOD_MS = 7 * DAY_MS;
/** US-008: a user keeps the last 30 days of `DIGEST` rows. */
const DIGEST_RETENTION_MS = 30 * DAY_MS;

/**
 * operator-telegram US-008: the daily digest of every link whose time has come. `TelegramCoreModule`
 * provides and exports it, and the dispatcher's tick calls `scheduleDue(now)` before it claims rows.
 *
 * A due link becomes one `DIGEST` row due now. The move of `digestNextAt` is guarded on the
 * `digestNextAt` that was read, inside the same transaction as the row, so two ticks reading the same
 * link add one digest between them. The next time is computed from `now`, so a time in which koda was
 * down leaves one digest, not one per missed day. A digest that still waits, because Telegram could not be reached or
 * refused the bot token, is replaced by the new one, which covers its period too.
 */
@Injectable()
export class TelegramDigestScheduler {
  private readonly logger = new Logger(TelegramDigestScheduler.name);

  constructor(
    @Inject(TELEGRAM_LINK_REPOSITORY) private readonly links: ITelegramLinkRepository,
    @Inject(TELEGRAM_DELIVERY_REPOSITORY) private readonly deliveries: ITelegramDeliveryRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  /**
   * Schedules a digest for every link whose `digestNextAt` is not after `now`. One link's failure is logged
   * and the links behind it still get theirs: the failing one is due first again on every later tick.
   */
  async scheduleDue(now: Date): Promise<void> {
    const due = await this.links.dueDigests(now, DUE_LIMIT);
    for (const link of due) {
      try {
        await this.scheduleOne(link, now);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.logger.error(`Telegram digest of ${link.userId} could not be scheduled: ${reason}`);
      }
    }
  }

  /** One link, in a transaction of its own: the guarded move, the row, and the row retention. */
  private async scheduleOne(link: TelegramLinkRecord, now: Date): Promise<void> {
    const expectedNextAt = link.digestNextAt;
    // `dueDigests` only answers links with a time at or before `now`, so this cannot be null.
    if (expectedNextAt === null) return;
    const nextNextAt = nextDigestAt(link.digestTime, link.timezone, now);

    await this.txManager.run(async () => {
      const moved = await this.links.moveDigest({
        userId: link.userId,
        expectedNextAt,
        nextNextAt,
        now,
      });
      if (!moved) return;
      const waitingSince = await this.deliveries.dropWaitingDigests(link.userId);
      await this.deliveries.queueDigest({
        userId: link.userId,
        periodStart: this.periodStart(waitingSince ?? link.digestLastAt, now),
        periodEnd: now,
        dueAt: now,
      });
      await this.deliveries.deleteOldDigests(link.userId, new Date(now.getTime() - DIGEST_RETENTION_MS));
    });
  }

  /**
   * Where the digest's period starts: at the last digest, or 24 hours before `now` when there was none,
   * and never more than 7 days before `now`.
   */
  private periodStart(digestLastAt: Date | null, now: Date): Date {
    const start = digestLastAt ?? new Date(now.getTime() - DAY_MS);
    const earliest = now.getTime() - MAX_PERIOD_MS;
    return start.getTime() < earliest ? new Date(earliest) : start;
  }
}

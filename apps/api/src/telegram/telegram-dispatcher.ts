import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { runAsSystemWriter } from '../action-context/action-context';
import { FLEET_CFG, type IFleetConfig } from '../config/fleet.config';
import { EmailAvailability } from '../email/email-availability';
import { NotificationPreferencesService } from '../notifications/notification-preferences.service';
import { SystemWriter } from '../permissions/system-writer.decorator';
import {
  TelegramDeliveryEnd,
  TelegramDeliveryKind,
  TelegramDeliveryRow,
  TelegramLinkRecord,
  TelegramNotificationContent,
} from './domain/telegram.domain';
import { TelegramClient, TelegramError } from './telegram-client';
import { TelegramConnections } from './telegram-connections';
import { TelegramDeliveryService } from './telegram-delivery.service';
import { TelegramDigestScheduler } from './telegram-digest.scheduler';
import { TelegramDigestBuilder } from './telegram-digest.builder';

/** Rows claimed per tick (spec §Sending: batch 20), the same as the e-mail dispatcher. */
const CLAIM_LIMIT = 20;

/** The scheduled tick every 5 seconds; one API instance, so no lease. */
const TICK_INTERVAL_MS = 5_000;

/** The kinds this dispatcher claims: one notification, or the digest of a day (US-009). */
const CLAIM_KINDS: ReadonlyArray<TelegramDeliveryKind> = ['NOTIFICATION', 'DIGEST'];

/** A row that fails on this attempt or later is FAILED, whatever the failure (spec §Sending). */
const MAX_ATTEMPTS = 5;

/** How many refused chats whose link could not be blocked yet the dispatcher keeps. */
const OWED_BLOCK_MAX = 500;

/** One row is one notification, so the minimal text never counts anything else. */
const MINIMAL_TEXT = 'koda needs you: 1 notification';

/** Why a queued message was skipped instead of sent. */
export type TelegramSkipReason =
  | 'USER_DISABLED'
  | 'NOT_CONNECTED'
  | 'READ'
  | 'CATEGORY_OFF'
  | 'DIGEST_OFF';

/** What one claimed row will do: be skipped with a reason, or go to a chat as this text. */
type RowPlan = { skip: TelegramSkipReason } | { chatId: string; text: string };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * operator-telegram US-007: the dispatcher of queued Telegram messages, the same shape as the e-mail
 * dispatcher. `tick` claims due `NOTIFICATION` rows and handles them one after the other; a row's
 * failure never stops the batch unless Telegram asked koda to slow down.
 *
 * The chat comes from `TelegramConnections` and the notification from `TelegramDeliveryService`, so this
 * class never touches Prisma. `writer:TelegramDispatcher` is on the audit allowlist beside the e-mail
 * dispatcher: the bookkeeping it writes is a row's own outcome.
 */
@Injectable()
@SystemWriter('system.telegram.dispatch')
export class TelegramDispatcher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelegramDispatcher.name);
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  /**
   * Chats Telegram refused whose link could not be blocked, as userId → chatId. No message goes to
   * such a chat until the block lands or the user connects another chat, and the block is retried on
   * every tick of its own, independent of the delivery rows (`retryOwedBlocks`).
   */
  private readonly owedBlocks = new Map<string, string>();

  constructor(
    private readonly deliveries: TelegramDeliveryService,
    private readonly connections: TelegramConnections,
    private readonly preferences: NotificationPreferencesService,
    private readonly client: TelegramClient,
    private readonly email: EmailAvailability,
    @Inject(FLEET_CFG) private readonly config: Pick<IFleetConfig, 'sweepEnabled'>,
    private readonly digests: TelegramDigestScheduler,
    private readonly digestBuilder: TelegramDigestBuilder,
  ) {}

  onModuleInit(): void {
    if (!this.config.sweepEnabled || !this.client.configured) return;

    this.timer = setInterval(() => {
      void this.runScheduledTick();
    }, TICK_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * The scheduled entry point: a tick that is still in flight suppresses the next interval, so two
   * scheduled ticks never overlap. A failure of the tick itself (claim) is logged, not thrown.
   *
   * The background entry runs as the `telegram` system component; a direct `tick` call keeps whatever
   * context its caller had, as the e-mail dispatcher does.
   */
  async runScheduledTick(now = new Date()): Promise<void> {
    await runAsSystemWriter(this, () => this.tickGuarded(now));
  }

  private async tickGuarded(now: Date): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.tick(now);
    } catch (error) {
      this.logger.error(`Telegram dispatch tick failed: ${messageOf(error)}`);
    } finally {
      this.ticking = false;
    }
  }

  /**
   * One tick: the refused chats whose block is still owed are blocked first, then the due digests are
   * scheduled, then up to 20 due rows are claimed and sent one after the other. A `scheduleDue`
   * failure is logged and the tick goes on to the rows.
   */
  async tick(now: Date): Promise<void> {
    await this.retryOwedBlocks(now);
    await this.scheduleDigests(now);
    const rows = await this.deliveries.claimDue(now, CLAIM_LIMIT, CLAIM_KINDS);
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      // The rows already claimed behind this one go back to the queue when Telegram rate-limits us.
      const stop = await this.handleRow(row, now, rows.slice(index + 1));
      if (stop) return;
    }
  }

  /**
   * operator-telegram US-008: the due digests of this tick. A failure of the scheduler is logged, never
   * thrown: the queued notifications of the same tick still go.
   */
  private async scheduleDigests(now: Date): Promise<void> {
    try {
      await this.digests.scheduleDue(now);
    } catch (error) {
      this.logger.error(`Telegram digest scheduling failed: ${messageOf(error)}`);
    }
  }

  /** One claimed row; answers true when the tick must end here (Telegram said `rate_limited`). */
  private async handleRow(
    row: TelegramDeliveryRow,
    now: Date,
    rest: readonly TelegramDeliveryRow[],
  ): Promise<boolean> {
    let plan: RowPlan;
    try {
      plan = await this.plan(row);
    } catch (error) {
      // A text that cannot be built is tried again like `unavailable`, and the rows after it still go.
      this.logger.warn(`telegram ${row.id} could not be prepared: ${messageOf(error)}`);
      await this.tryAgain(row, now, messageOf(error));
      return false;
    }

    if ('skip' in plan) {
      await this.settleQuietly(row, { status: 'SKIPPED', reason: plan.skip }, now);
      return false;
    }

    try {
      await this.client.sendMessage(plan.chatId, plan.text);
    } catch (error) {
      return this.handleSendFailure(row, plan.chatId, error, now, rest);
    }

    await this.settleQuietly(row, { status: 'SENT' }, now);
    return false;
  }

  /**
   * What a row is for, in the order the skip reasons are tested (spec §Sending): a missing or disabled
   * user, then no link or a blocked one, then — for a notification — one that was read, then a category
   * that was switched off for Telegram since the message was queued, and for a digest a digest that was
   * switched off since. Throws when the text cannot be built.
   */
  private async plan(row: TelegramDeliveryRow): Promise<RowPlan> {
    const content = await this.deliveries.content(row);
    if (content.userDisabled) return { skip: 'USER_DISABLED' };

    const link = await this.connections.find(row.userId);
    if (link === null || link.blockedAt !== null) return { skip: 'NOT_CONNECTED' };

    // A chat Telegram already refused whose block is still owed is treated as blocked: nothing goes
    // there until the write lands. A new chat of the same user is a new connection, and the old
    // refusal is not its.
    const owedChat = this.owedBlocks.get(row.userId);
    if (owedChat !== undefined) {
      if (owedChat === link.chatId) return { skip: 'NOT_CONNECTED' };
      this.owedBlocks.delete(row.userId);
    }

    if (row.kind === 'DIGEST') return this.digestPlan(row, link);

    const notification = content.notification;
    // A `NOTIFICATION` row always has its notification: the foreign key deletes the row with it. Without
    // one there is no text to build, so the row is retried and logged instead of silently skipped.
    if (notification === null) throw new Error(`telegram ${row.id} has no notification to send`);
    if (notification.readAt !== null) return { skip: 'READ' };

    const allowed = await this.preferences.telegramAllowedUserIds([row.userId], notification.category);
    if (!allowed.has(row.userId)) return { skip: 'CATEGORY_OFF' };

    return {
      chatId: link.chatId,
      text: link.minimalText ? this.minimalText() : this.notificationText(notification),
    };
  }

  /**
   * operator-telegram US-009: what a `DIGEST` row sends — the digest of its period, built for the time
   * zone and the minimal-text switch of the link. A row without a period cannot be built: it is thrown
   * so the row is logged and tried again instead of silently skipped.
   */
  private async digestPlan(row: TelegramDeliveryRow, link: TelegramLinkRecord): Promise<RowPlan> {
    if (!link.digestEnabled) return { skip: 'DIGEST_OFF' };
    const { periodStart, periodEnd } = row;
    if (periodStart === null || periodEnd === null) throw new Error(`telegram ${row.id} has no period to digest`);

    const text = await this.digestBuilder.build(
      { userId: row.userId, timezone: link.timezone, minimalText: link.minimalText },
      { start: periodStart, end: periodEnd },
    );
    return { chatId: link.chatId, text };
  }

  /** Title, the body when there is one, then the absolute link: two or three lines. */
  private notificationText(notification: TelegramNotificationContent): string {
    const lines = [notification.title];
    if (notification.body !== null && notification.body.trim() !== '') lines.push(notification.body);
    lines.push(this.email.webUrl(notification.link));
    return lines.join('\n');
  }

  /** The minimal text: one fixed line about the one notification, then the inbox address. */
  private minimalText(): string {
    return `${MINIMAL_TEXT}\n${this.email.webUrl('/notifications')}`;
  }

  /**
   * A send that failed. `refused` blocks the link for that chat and fails the row: a block that cannot
   * be written is remembered as owed rather than retried through the message, so the chat is refused
   * no further send and the block is tried again on its own (`retryOwedBlocks`). `rate_limited` puts
   * this row and the rows claimed behind it back for `retryAfterSec` and ends the tick — each of those
   * rows was claimed, so a row that is now out of attempts is failed instead; anything else is retried
   * with backoff, unless the row is out of attempts.
   */
  private async handleSendFailure(
    row: TelegramDeliveryRow,
    chatId: string,
    error: unknown,
    now: Date,
    rest: readonly TelegramDeliveryRow[],
  ): Promise<boolean> {
    const failure = error instanceof TelegramError ? error.failure : { kind: 'unavailable' as const };
    const reason = messageOf(error);

    if (failure.kind === 'refused') {
      if (!(await this.blockQuietly(row, chatId, now))) this.oweBlock(row.userId, chatId);
      await this.settleQuietly(row, { status: 'FAILED', reason }, now);
      return false;
    }

    if (failure.kind === 'rate_limited') {
      const dueAt = new Date(now.getTime() + failure.retryAfterSec * 1000);
      if (row.attempts >= MAX_ATTEMPTS) {
        await this.settleQuietly(row, { status: 'FAILED', reason }, now);
      } else {
        await this.retryQuietly(row.id, dueAt, reason);
      }
      for (const other of rest) {
        // A claim cut short by the row before it still counts as an attempt: out of attempts, the
        // row is FAILED rather than kept waiting for the next rate limit.
        if (other.attempts >= MAX_ATTEMPTS) {
          await this.settleQuietly(other, { status: 'FAILED', reason: 'rate_limited' }, now);
        } else {
          await this.retryQuietly(other.id, dueAt, 'rate_limited');
        }
      }
      return true;
    }

    if (failure.kind === 'rejected' || row.attempts >= MAX_ATTEMPTS) {
      await this.settleQuietly(row, { status: 'FAILED', reason }, now);
      return false;
    }

    await this.retryQuietly(row.id, this.backoffDue(row.attempts, now), reason);
    return false;
  }

  /** Puts the row back for a later tick like `unavailable`, or fails it once it is out of attempts. */
  private async tryAgain(row: TelegramDeliveryRow, now: Date, reason: string): Promise<void> {
    if (row.attempts >= MAX_ATTEMPTS) {
      await this.settleQuietly(row, { status: 'FAILED', reason }, now);
      return;
    }
    await this.retryQuietly(row.id, this.backoffDue(row.attempts, now), reason);
  }

  /** `2^attempts` minutes: the first retry waits two minutes, the second four. */
  private backoffDue(attempts: number, now: Date): Date {
    return new Date(now.getTime() + 2 ** Math.max(1, attempts) * 60_000);
  }

  /**
   * Blocks the link for the chat Telegram refused. Answers whether the write landed: a false answer from
   * the repository is not a failure (the link no longer has that chat, so there is nothing to block),
   * while a throw means the block is still owed and the caller remembers it (`oweBlock`).
   */
  private async blockQuietly(row: TelegramDeliveryRow, chatId: string, now: Date): Promise<boolean> {
    try {
      await this.connections.block(row.userId, chatId, now);
      return true;
    } catch (error) {
      this.logger.error(`telegram ${row.id} link could not be blocked: ${messageOf(error)}`);
      return false;
    }
  }

  /**
   * Remembers that a chat Telegram refused still has to be blocked. The map is bounded: the oldest
   * obligation is dropped with a log when a new one would pass the cap, so a storage that stays
   * unavailable cannot grow it without limit.
   */
  private oweBlock(userId: string, chatId: string): void {
    if (this.owedBlocks.size >= OWED_BLOCK_MAX && !this.owedBlocks.has(userId)) {
      const oldest = this.owedBlocks.keys().next().value;
      if (oldest !== undefined) {
        this.owedBlocks.delete(oldest);
        this.logger.error(`telegram link of ${oldest} could not be blocked and is no longer remembered`);
      }
    }
    this.owedBlocks.set(userId, chatId);
  }

  /**
   * The refused chats whose block could not be written. Each tick blocks them again, before any row is
   * claimed and independent of the delivery rows that failed: a landed block (or a link that no longer
   * has that chat, which answers false) settles the obligation, and a write that fails again leaves it
   * owed and the chat unsent.
   */
  private async retryOwedBlocks(now: Date): Promise<void> {
    for (const [userId, chatId] of [...this.owedBlocks]) {
      try {
        await this.connections.block(userId, chatId, now);
        this.owedBlocks.delete(userId);
      } catch (error) {
        this.logger.error(`telegram link of ${userId} could not be blocked: ${messageOf(error)}`);
      }
    }
  }

  /**
   * Settles a row. A settle that cannot be written is logged and recovered (see `recoverSettle`), so a
   * send that already went is not repeated by the mere expiry of the two-minute claim lock.
   */
  private async settleQuietly(
    row: TelegramDeliveryRow,
    end: TelegramDeliveryEnd,
    now: Date,
  ): Promise<void> {
    try {
      await this.deliveries.settle(row.id, end, now);
    } catch (error) {
      const reason = messageOf(error);
      this.logger.error(`telegram ${row.id} could not be settled as ${end.status}: ${reason}`);
      await this.recoverSettle(row, now, reason);
    }
  }

  /**
   * What a row whose settle could not be written gets instead (spec §Failure Handling: a row that
   * cannot be settled is tried again like `unavailable`): the same backoff, or — once it is out of
   * attempts — one attempt at its terminal `FAILED`. A storage that refuses that write too is logged,
   * and the claim lock of two minutes is the last resort that hands the row back.
   */
  private async recoverSettle(row: TelegramDeliveryRow, now: Date, reason: string): Promise<void> {
    if (row.attempts < MAX_ATTEMPTS) {
      await this.retryQuietly(row.id, this.backoffDue(row.attempts, now), reason);
      return;
    }
    try {
      await this.deliveries.settle(row.id, { status: 'FAILED', reason }, now);
    } catch (error) {
      this.logger.error(`telegram ${row.id} could not be settled as FAILED: ${messageOf(error)}`);
    }
  }

  private async retryQuietly(id: string, dueAt: Date, reason: string): Promise<void> {
    try {
      await this.deliveries.retryAt(id, dueAt, reason);
    } catch (error) {
      this.logger.error(`telegram ${id} could not be put back for a later tick: ${messageOf(error)}`);
    }
  }
}

import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { runAsSystemWriter } from '../action-context/action-context';
import { FLEET_CFG, type IFleetConfig } from '../config/fleet.config';
import { EmailAvailability } from '../email/email-availability';
import { NotificationPreferencesService } from '../notifications/notification-preferences.service';
import { PermissionService } from '../permissions/permission.service';
import { SystemWriter } from '../permissions/system-writer.decorator';
import {
  TelegramDeliveryEnd,
  TelegramDeliveryKind,
  TelegramDeliveryRow,
  TelegramLinkRecord,
  TelegramNotificationContent,
  TelegramOwedBlock,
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

/** How long nothing is sent after Telegram refused the bot token itself. */
const BOT_REFUSED_PAUSE_MS = 60_000;

/** How many refused chats whose link could not be blocked yet the dispatcher keeps in memory. */
export const OWED_BLOCK_MAX = 500;

/** Per-tick budgets for memory-only recovery and for durable recovery, independent of queue size. */
const BLOCK_RETRY_LIMIT = 20;

/** One row is one notification, so the minimal text never counts anything else. */
const MINIMAL_TEXT = 'koda needs you: 1 notification';

/** Why a queued message was skipped instead of sent. */
export type TelegramSkipReason =
  | 'USER_DISABLED'
  | 'NOT_CONNECTED'
  | 'READ'
  | 'NO_ACCESS'
  | 'CATEGORY_OFF'
  | 'DIGEST_OFF';

/** The connection a message goes to: the chat, and the version of the link that chose it. */
interface RowTarget {
  chatId: string;
  linkedAt: Date;
}

/** What one claimed row will do: be skipped with a reason, or go to a connection as this text. */
type RowPlan = { skip: TelegramSkipReason } | (RowTarget & { text: string });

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
   * Only refusals not yet persisted. Never evicted: at capacity dispatch pauses before another send.
   * Durable refusals are checked independently for every delivery, not cached in this bounded map.
   */
  private readonly owedBlocks = new Map<string, TelegramOwedBlock>();
  /** Keyset position advances even on failed blocks, so a failing page cannot starve later users. */
  private owedBlockCursor: string | undefined;
  /**
   * Nothing is claimed before this moment: set when Telegram asked koda to slow down or refused the bot
   * token, so the next ticks neither send into the pause nor use up the attempts of the rows they claim.
   */
  private pausedUntilMs = 0;
  /** The clock when the running tick began: a pause is measured from the failure, not from `now`. */
  private tickStartedMs = 0;

  constructor(
    private readonly deliveries: TelegramDeliveryService,
    private readonly connections: TelegramConnections,
    private readonly preferences: NotificationPreferencesService,
    private readonly client: TelegramClient,
    private readonly email: EmailAvailability,
    @Inject(FLEET_CFG) private readonly config: Pick<IFleetConfig, 'sweepEnabled'>,
    private readonly digests: TelegramDigestScheduler,
    private readonly digestBuilder: TelegramDigestBuilder,
    private readonly permissions: PermissionService,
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
   * Recover bounded batches of refused connections before scheduling or claiming deliveries. Failed
   * durable reads fail closed. A full memory-only queue pauses dispatch rather than losing a refusal.
   */
  async tick(now: Date): Promise<void> {
    this.tickStartedMs = Date.now();
    if (!(await this.retryOwedBlocks(now))) return;
    if (this.owedBlocks.size >= OWED_BLOCK_MAX) return;
    await this.scheduleDigests(now);
    if (now.getTime() < this.pausedUntilMs) return;
    const rows = await this.deliveries.claimDue(now, CLAIM_LIMIT, CLAIM_KINDS);
    for (let index = 0; index < rows.length; index += 1) {
      if (this.owedBlocks.size >= OWED_BLOCK_MAX) {
        for (const pending of rows.slice(index)) await this.tryAgain(pending, now, 'block recovery full');
        return;
      }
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

  /** One claimed row; answers true when the tick must end here (`rate_limited` or `bot_refused`). */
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
      return this.handleSendFailure(row, plan, error, now, rest);
    }

    await this.settleQuietly(row, { status: 'SENT' }, now);
    return false;
  }

  /**
   * What a row is for, in the order the skip reasons are tested (spec §Sending): a missing or disabled
   * user, then no link or a blocked one, then — for a notification — one that was read, then a project
   * the user can no longer read (the message may have waited for an outage), then a category that was switched off for Telegram since the message was queued, and for a digest a digest that was
   * switched off since. Throws when the text cannot be built.
   */
  private async plan(row: TelegramDeliveryRow): Promise<RowPlan> {
    const content = await this.deliveries.content(row);
    if (content.userDisabled) return { skip: 'USER_DISABLED' };

    const link = await this.connections.find(row.userId);
    if (link === null || link.blockedAt !== null) return { skip: 'NOT_CONNECTED' };

    // A connection Telegram already refused whose block is still owed is treated as blocked: nothing
    // goes there until the write lands. A new connection of the same user — another chat, or the same
    // chat connected again — is not the refused one, so the old refusal is not its.
    const owed = this.owedBlocks.get(row.userId) ?? await this.connections.owedBlock(row.userId);
    if (owed != null) {
      if (this.isRefusedConnection(owed, link)) return { skip: 'NOT_CONNECTED' };
      this.owedBlocks.delete(row.userId);
      await this.clearOwedBlockQuietly(owed);
    }

    if (row.kind === 'DIGEST') return this.digestPlan(row, link);

    const notification = content.notification;
    // A `NOTIFICATION` row always has its notification: the foreign key deletes the row with it. Without
    // one there is no text to build, so the row is retried and logged instead of silently skipped.
    if (notification === null) throw new Error(`telegram ${row.id} has no notification to send`);
    if (notification.readAt !== null) return { skip: 'READ' };

    if (notification.projectId !== null) {
      const keys = await this.permissions.effectiveKeys(
        { type: 'USER', id: row.userId }, { projectId: notification.projectId },
      );
      if (!keys.has('project.read')) return { skip: 'NO_ACCESS' };
    }

    const allowed = await this.preferences.telegramAllowedUserIds([row.userId], notification.category);
    if (!allowed.has(row.userId)) return { skip: 'CATEGORY_OFF' };

    return {
      chatId: link.chatId,
      linkedAt: link.linkedAt,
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
    return { chatId: link.chatId, linkedAt: link.linkedAt, text };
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
   * rows was claimed, so a row that is now out of attempts is failed instead. `bot_refused` says nothing
   * about the message: this row and the rest go back without using an attempt, until the token is corrected.
   * Anything else is retried with backoff, unless the row is out of attempts.
   */
  private async handleSendFailure(
    row: TelegramDeliveryRow,
    target: RowTarget,
    error: unknown,
    now: Date,
    rest: readonly TelegramDeliveryRow[],
  ): Promise<boolean> {
    const failure = error instanceof TelegramError ? error.failure : { kind: 'unavailable' as const };
    const reason = messageOf(error);

    if (failure.kind === 'refused') {
      // The obligation names the connection that was refused, not just the chat: the same chat
      // connected again is a new connection and this refusal is not its.
      const refused: TelegramOwedBlock = {
        userId: row.userId,
        chatId: target.chatId,
        linkedAt: target.linkedAt,
      };
      if (!(await this.blockQuietly(refused, now))) await this.oweBlock(refused);
      await this.settleQuietly(row, { status: 'FAILED', reason }, now);
      return false;
    }

    if (failure.kind === 'bot_refused') {
      const dueAt = new Date(now.getTime() + BOT_REFUSED_PAUSE_MS);
      this.pausedUntilMs = dueAt.getTime();
      this.logger.error(
        'Telegram refused the bot token: no message is sent until TELEGRAM_BOT_TOKEN is corrected and the API restarted',
      );
      for (const held of [row, ...rest]) await this.releaseQuietly(held.id, dueAt, reason);
      return true;
    }

    if (failure.kind === 'rate_limited') {
      const dueAt = new Date(now.getTime() + this.tickElapsedMs() + failure.retryAfterSec * 1000);
      this.pausedUntilMs = dueAt.getTime();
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
      this.logger.warn(`telegram ${row.id} was given up after ${row.attempts} attempt(s): ${reason}`);
      await this.settleQuietly(row, { status: 'FAILED', reason }, now);
      return false;
    }

    await this.retryQuietly(row.id, this.backoffDue(row.attempts, now), reason);
    return false;
  }

  /** How long the running tick has taken, in whole seconds: a slow batch can use up most of a pause. */
  private tickElapsedMs(): number {
    return Math.max(0, Math.floor((Date.now() - this.tickStartedMs) / 1000)) * 1000;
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
   * Blocks the connection Telegram refused, only while the link still has that chat and that connection
   * version. Answers whether the obligation can be dropped: a false answer from the repository is not a
   * failure (the user connected again, so there is nothing to block), while a throw means the block is
   * still owed and the caller remembers it (`oweBlock`).
   */
  private async blockQuietly(obligation: TelegramOwedBlock, now: Date): Promise<boolean> {
    try {
      await this.connections.block(obligation.userId, obligation.chatId, now, obligation.linkedAt);
      return true;
    } catch (error) {
      this.logger.error(`telegram link of ${obligation.userId} could not be blocked: ${messageOf(error)}`);
      return false;
    }
  }

  /**
   * Persist first; per-delivery durable checks keep the refusal effective even in this batch. If the
   * write fails, keep it in memory until persistence or blocking succeeds. The send loop reserves room
   * before sending, so this map never exceeds OWED_BLOCK_MAX and never drops an unresolved refusal.
   */
  private async oweBlock(obligation: TelegramOwedBlock): Promise<void> {
    if (!(await this.persistQuietly(obligation))) this.owedBlocks.set(obligation.userId, obligation);
  }

  /** Writes the obligation to the links store; false when storage refused it, so memory still holds it. */
  private async persistQuietly(obligation: TelegramOwedBlock): Promise<boolean> {
    try {
      await this.connections.oweBlock(obligation);
      return true;
    } catch (error) {
      this.logger.error(`telegram block obligation of ${obligation.userId} could not be stored: ${messageOf(error)}`);
      return false;
    }
  }

  /** Drops an obligation that no longer applies; a failure only leaves it to be retried on a later tick. */
  private async clearOwedBlockQuietly(obligation: TelegramOwedBlock): Promise<void> {
    try {
      await this.connections.clearOwedBlock(obligation);
    } catch (error) {
      this.logger.error(
        `telegram block obligation of ${obligation.userId} could not be cleared: ${messageOf(error)}`,
      );
    }
  }

  /**
   * One durable page plus one memory-only batch per tick. Both advance past failures: the durable
   * keyset wraps after the last page, and memory-only failures rotate to the tail. Durable records
   * never enter the memory queue; suppression does not depend on which page was retried this tick.
   */
  private async retryOwedBlocks(now: Date): Promise<boolean> {
    let durable: TelegramOwedBlock[];
    try {
      durable = await this.connections.owedBlocks(BLOCK_RETRY_LIMIT, this.owedBlockCursor);
    } catch (error) {
      this.logger.error(`telegram block obligations could not be read: ${messageOf(error)}`);
      return false;
    }
    this.owedBlockCursor = durable.length < BLOCK_RETRY_LIMIT ? undefined : durable.at(-1)?.userId;

    for (const obligation of [...this.owedBlocks.values()].slice(0, BLOCK_RETRY_LIMIT)) {
      const persisted = await this.persistQuietly(obligation);
      const blocked = await this.blockQuietly(obligation, now);
      this.owedBlocks.delete(obligation.userId);
      if (!persisted && !blocked) this.owedBlocks.set(obligation.userId, obligation);
      if (blocked) await this.clearOwedBlockQuietly(obligation);
    }
    for (const obligation of durable) {
      // A memory-only refusal is newer than a durable record of the same user.
      if (this.owedBlocks.has(obligation.userId)) continue;
      if (await this.blockQuietly(obligation, now)) await this.clearOwedBlockQuietly(obligation);
    }
    return true;
  }

  /** Whether the refusal is this very connection's: the same chat and the same connection version. */
  private isRefusedConnection(obligation: TelegramOwedBlock, link: TelegramLinkRecord): boolean {
    return obligation.chatId === link.chatId && obligation.linkedAt.getTime() === link.linkedAt.getTime();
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

  private async releaseQuietly(id: string, dueAt: Date, reason: string): Promise<void> {
    try {
      await this.deliveries.release(id, dueAt, reason);
    } catch (error) {
      this.logger.error(`telegram ${id} could not be released for a later tick: ${messageOf(error)}`);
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

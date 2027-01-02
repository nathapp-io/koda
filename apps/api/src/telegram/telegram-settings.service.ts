import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AppException, NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { ConflictAppException } from '../common/exceptions/conflict-app.exception';
import { canonicalTimezone, CronInputError } from '../fleet/schedules/cron-schedule';
import {
  ITelegramLinkRepository,
  TELEGRAM_LINK_REPOSITORY,
  TelegramLinkRecord,
  TelegramLinkSettingsUpdate,
} from './domain/telegram.domain';
import type {
  TelegramLinkSettingsView,
  TelegramLinkStartView,
  TelegramSettingsView,
} from './dto/telegram-settings.dto';
import type { TelegramSettingsChange } from './dto/update-telegram-settings.dto';
import { DEFAULT_DIGEST_TIME, nextDigestAt } from './next-digest-at';
import { TelegramClient } from './telegram-client';

/** US-003: the code Telegram is sent is 24 random bytes, and it is worth 10 minutes. */
const CODE_BYTES = 24;
export const TELEGRAM_CODE_TTL_MS = 10 * 60_000;

/** US-008: the settings a change may carry, in the summary names the audit entry gives them, sorted. */
const CHANGE_FIELDS = ['minimalText', 'digestEnabled', 'digestTime', 'timezone'] as const;

function fieldNames(change: TelegramSettingsChange): string {
  return CHANGE_FIELDS.filter((field) => change[field] !== undefined).sort().join(', ');
}

/** US-003: the only form of the code koda keeps. */
export function telegramCodeHash(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

/** The link as the settings page reads it: everything but the chat id. */
function toLinkView(record: TelegramLinkRecord): TelegramLinkSettingsView {
  return {
    chatName: record.chatName,
    linkedAt: record.linkedAt,
    blocked: record.blockedAt !== null,
    minimalText: record.minimalText,
    digestEnabled: record.digestEnabled,
    digestTime: record.digestTime,
    timezone: record.timezone,
    digestNextAt: record.digestNextAt,
  };
}

/** A zone the settings page may store; an unknown one is the caller's mistake, so 400. */
function zoneOf(timezone: string): string {
  try {
    return canonicalTimezone(timezone);
  } catch (error) {
    if (error instanceof CronInputError) {
      throw new ValidationAppException({ reason: error.message }, 'telegram.timezone');
    }
    throw error;
  }
}

/**
 * operator-telegram US-003: a user's Telegram settings. Connecting starts with a one-time code the
 * user hands to the bot (`startLink`), and ends by forgetting the link and any waiting code
 * (`disconnect`). The code exists in the answer of `startLink` only: the store keeps its SHA-256, and
 * neither the log nor the audit entry ever sees it.
 */
@Injectable()
export class TelegramSettingsService {
  constructor(
    @Inject(TELEGRAM_LINK_REPOSITORY) private readonly links: ITelegramLinkRepository,
    private readonly client: TelegramClient,
    private readonly audit: AuditRecorder,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  /** What the settings page reads: whether a bot is set up, a waiting code and the chat. */
  async settings(userId: string, now: Date = new Date()): Promise<TelegramSettingsView> {
    // In this order, not at once: connecting a chat takes the code and writes the link in one commit. Read the
    // other way round, a commit in between answers neither, which the page shows as a code that ran out.
    const pendingUntil = await this.links.pendingCode(userId, now);
    const link = await this.links.find(userId);
    return {
      available: this.client.configured,
      pendingUntil,
      link: link === null ? null : toLinkView(link),
    };
  }

  /**
   * Starts a connection: one fresh code, replacing any earlier one, and the two forms Telegram takes it
   * in. The Bot API is asked for the bot's username before anything is written, so a Telegram that
   * cannot be reached answers 503 and leaves no code behind. That call is outside the transaction that
   * stores the code and records the audit entry: no network call is ever held across a transaction.
   */
  async startLink(userId: string, timezone: string, now: Date = new Date()): Promise<TelegramLinkStartView> {
    const zone = zoneOf(timezone);
    if (!this.client.configured) throw new ConflictAppException({}, 'telegram');
    const bot = await this.botUsername();
    const code = randomBytes(CODE_BYTES).toString('base64url');
    const expiresAt = new Date(now.getTime() + TELEGRAM_CODE_TTL_MS);

    await this.audit.audited(
      () => this.links.saveCode({ userId, codeHash: telegramCodeHash(code), timezone: zone, expiresAt }),
      () => this.entry(userId, 'connect started'),
    );

    return { url: `https://t.me/${bot}?start=${code}`, command: `/start ${code}`, expiresAt };
  }

  /**
   * operator-telegram US-004: takes a code the chat sent to the bot and connects the chat, in one
   * transaction with the audit entry. A code that is unknown, used or expired answers false and
   * changes nothing. A wait on a chat that already has a link keeps that link's zone and digest time
   * as its next time; a new link starts at 08:00 in the code's time zone.
   *
   * The existing link is read under its row lock, as `updateSettings` reads it: a PATCH that commits a
   * new time or zone cannot slip between this read and the connect write, so the upsert carries the
   * settings the locked link still has and a `digestNextAt` computed from them.
   */
  async connectChat(
    input: { code: string; chatId: string; chatName: string },
    now: Date,
  ): Promise<boolean> {
    let userId: string | null = null;
    return this.audit.audited(
      async () => {
        const taken = await this.links.takeCode(telegramCodeHash(input.code), now);
        if (taken === null) return false;
        userId = taken.userId;
        const existing = await this.links.lock(taken.userId);
        const timezone = existing === null ? taken.timezone : existing.timezone;
        const digestTime = existing === null ? DEFAULT_DIGEST_TIME : existing.digestTime;
        await this.links.connect({
          userId: taken.userId,
          chatId: input.chatId,
          chatName: input.chatName,
          timezone,
          digestNextAt: nextDigestAt(digestTime, timezone, now),
          now,
        });
        return true;
      },
      (connected) => (connected && userId !== null ? [this.connectEntry(userId)] : []),
    );
  }

  /** US-004: whether any unexpired connect code waits, so the poller asks Telegram only while somebody waits. */
  async hasPendingCode(now: Date): Promise<boolean> {
    return this.links.hasPendingCode(now);
  }

  /** Ends the connection: the link and any waiting code. Nothing to end records nothing. */
  async disconnect(userId: string): Promise<void> {
    await this.audit.audited(
      () => this.links.disconnect(userId),
      (deleted) => (deleted ? [this.entry(userId, 'disconnected')] : []),
    );
  }

  /**
   * operator-telegram US-008: changes the chat's settings. A change of the digest switch, the time or
   * the zone sets `digestNextAt` to the next such time after `now`, or to null when the digest is off;
   * any other change leaves it as it was. One audit entry names the fields the change carried. No link
   * means there is nothing to change: 404.
   *
   * The read, the computation and the write run in one transaction with the link row locked, so two
   * concurrent schedule changes serialize: the second reads the first one's committed time and zone and
   * computes `digestNextAt` from the values it ends up storing.
   */
  async updateSettings(
    userId: string,
    change: TelegramSettingsChange,
    now: Date = new Date(),
  ): Promise<TelegramSettingsView> {
    // An unknown zone is the caller's mistake: `zoneOf` answers 400 before anything is locked or written.
    const timezone = change.timezone === undefined ? undefined : zoneOf(change.timezone);
    const digestTime = change.digestTime;
    const digestEnabled = change.digestEnabled;
    const summary = `fields: ${fieldNames(change)}`;

    await this.txManager.run(async () => {
      const link = await this.links.lock(userId);
      if (link === null) throw new NotFoundAppException({}, 'telegram');

      const scheduleChanged =
        (digestEnabled !== undefined && digestEnabled !== link.digestEnabled) ||
        (digestTime !== undefined && digestTime !== link.digestTime) ||
        (timezone !== undefined && timezone !== link.timezone);

      let digestNextAt: Date | null | undefined;
      if (scheduleChanged) {
        digestNextAt = (digestEnabled ?? link.digestEnabled)
          ? nextDigestAt(digestTime ?? link.digestTime, timezone ?? link.timezone, now)
          : null;
      }

      const patch: TelegramLinkSettingsUpdate = {
        userId,
        ...(change.minimalText === undefined ? {} : { minimalText: change.minimalText }),
        ...(digestEnabled === undefined ? {} : { digestEnabled }),
        ...(digestTime === undefined ? {} : { digestTime }),
        ...(timezone === undefined ? {} : { timezone }),
        ...(digestNextAt === undefined ? {} : { digestNextAt }),
      };

      // A link a concurrent disconnect removed is gone, not changed.
      if (!(await this.links.updateSettings(patch))) throw new NotFoundAppException({}, 'telegram');
      await this.audit.record(this.entry(userId, summary));
    });

    return this.settings(userId, now);
  }

  /** The bot's username, or 503: Telegram is unreachable and no code may be stored. */
  private async botUsername(): Promise<string> {
    try {
      return await this.client.botUsername();
    } catch {
      // koda has no service-unavailable AppException, so 503 is built inline as the passkey routes build
      // theirs. The prefix `telegram` pairs the answer with `telegram.503`.
      throw new AppException(503, {}, 'telegram', 503);
    }
  }

  /** The one audit entry a connect or a disconnect records. */
  private entry(userId: string, summary: string) {
    return {
      key: 'notification.telegram.update',
      resourceType: 'user',
      resourceId: userId,
      projectId: null,
      summary,
    };
  }

  /** US-004: the audit entry the poller's connect records, as the `telegram` system component. */
  private connectEntry(userId: string) {
    return {
      key: 'system.telegram.link',
      resourceType: 'user',
      resourceId: userId,
      projectId: null,
      summary: 'connected',
    };
  }
}

/**
 * operator-telegram US-002: what the Telegram stores keep — the records they answer, the values they
 * write, and the two module-private repository tokens.
 */
import type { NotificationCategory } from '../../notifications/notification.types';

/** What a queued message is for: one notification, or the daily digest. */
export type TelegramDeliveryKind = 'NOTIFICATION' | 'DIGEST';

export type TelegramDeliveryStatus = 'PENDING' | 'SENDING' | 'SENT' | 'SKIPPED' | 'FAILED';

/** The three outcomes `settle` stores: a message that went, one that was refused, one that failed. */
export type TelegramSettledStatus = 'SENT' | 'SKIPPED' | 'FAILED';

/** Claim lock: two minutes (spec §Tables), the same as the e-mail schedule. */
export const TELEGRAM_LOCK_MS = 2 * 60_000;
/** `lastError` is capped at 500 characters (AC-13). */
export const TELEGRAM_LAST_ERROR_MAX = 500;

/** The one chat of a user, with the settings the settings page changes. */
export interface TelegramLinkRecord {
  userId: string;
  chatId: string;
  chatName: string;
  linkedAt: Date;
  blockedAt: Date | null;
  minimalText: boolean;
  digestEnabled: boolean;
  digestTime: string;
  timezone: string;
  digestNextAt: Date | null;
  digestLastAt: Date | null;
}

/**
 * The settings `PATCH /me/telegram` writes, with the digest next time it decides. A field that is
 * absent is left as it is; `digestNextAt: null` clears it.
 */
export interface TelegramLinkSettingsUpdate {
  userId: string;
  minimalText?: boolean;
  digestEnabled?: boolean;
  digestTime?: string;
  timezone?: string;
  digestNextAt?: Date | null;
}

/**
 * operator-telegram US-007: a chat Telegram refused whose link could not be blocked yet. `linkedAt` is
 * the version of the connection that was refused — a later connection of the same chat, even with the
 * same chat id, is a new one and is not the refused connection.
 */
export interface TelegramOwedBlock {
  userId: string;
  chatId: string;
  linkedAt: Date;
}

/** One digest to queue for a user's period (`periodEnd` is now). */
export interface NewTelegramDigest {
  userId: string;
  periodStart: Date;
  periodEnd: Date;
  dueAt: Date;
}

export interface TelegramCodeInput {
  userId: string;
  codeHash: string;
  timezone: string;
  expiresAt: Date;
}

/** Whose code a `takeCode` took. */
export interface TelegramTakenCode {
  userId: string;
  timezone: string;
}

export interface TelegramConnectInput {
  userId: string;
  chatId: string;
  chatName: string;
  timezone: string;
  digestNextAt: Date;
  now: Date;
}

/** One notification to queue a message for. `dueAt` is the notification's `createdAt`: there is no delay. */
export interface NewTelegramNotification {
  notificationId: string;
  userId: string;
  dueAt: Date;
}

export interface TelegramDeliveryRow {
  id: string;
  userId: string;
  kind: TelegramDeliveryKind;
  notificationId: string | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  status: TelegramDeliveryStatus;
  skipReason: string | null;
  attempts: number;
  dueAt: Date;
  lockedUntil: Date | null;
  lastError: string | null;
  sentAt: Date | null;
  createdAt: Date;
}

/**
 * operator-telegram US-007: the notification a queued message is for, as the dispatcher reads it. Only
 * what the text needs: the category decides the switch, the title, body and link make the message and
 * `readAt` decides whether the reader already has it.
 */
export interface TelegramNotificationContent {
  /** Null for a notification that belongs to no project. */
  projectId: string | null;
  category: NotificationCategory;
  title: string;
  body: string | null;
  link: string;
  readAt: Date | null;
}

/**
 * operator-telegram US-007: what one claimed row needs of its user and its notification. `userDisabled`
 * is true for a missing user as well as a disabled one, so the dispatcher never tells them apart;
 * `notification` is null for a `DIGEST` row, which has no notification of its own.
 */
export interface TelegramDeliveryContent {
  userDisabled: boolean;
  notification: TelegramNotificationContent | null;
}

/** How a claimed message ended. `reason` is the skip reason or the error, depending on the status. */
export interface TelegramDeliveryEnd {
  status: TelegramSettledStatus;
  reason?: string;
}

/**
 * Links and codes. Not an `AbstractPrismaRepository`, like `EmailScheduleRepository`: every method is a
 * filtered write, a claim or a raw statement instead of a create/read/update/delete of one record.
 */
export interface ITelegramLinkRepository {
  find(userId: string): Promise<TelegramLinkRecord | null>;
  /** The link under a row lock; must be called inside a transaction, which holds the lock. */
  lock(userId: string): Promise<TelegramLinkRecord | null>;
  /** Unblocked links among these users. */
  connectedUserIds(userIds: readonly string[]): Promise<ReadonlySet<string>>;
  /** Replaces the user's code. */
  saveCode(input: TelegramCodeInput): Promise<void>;
  /** The expiry of the user's code, null when there is none or it has expired. */
  pendingCode(userId: string, now: Date): Promise<Date | null>;
  hasPendingCode(now: Date): Promise<boolean>;
  /** Deletes the unexpired code with this hash and answers whose it was. Only one caller gets the answer. */
  takeCode(codeHash: string, now: Date): Promise<TelegramTakenCode | null>;
  /** Creates the link, or gives an existing one the new chat, clears `blockedAt` and keeps its settings. */
  connect(input: TelegramConnectInput): Promise<void>;
  /** Deletes the link and the code. False when there was neither. */
  disconnect(userId: string): Promise<boolean>;
  /** Only while the link still has this chat — and, when given, this connection version. */
  block(userId: string, chatId: string, now: Date, linkedAt?: Date): Promise<boolean>;
  /**
   * Remembers a chat Telegram refused whose link could not be blocked yet, so a restart does not forget
   * the refusal. A repeat replaces the user's earlier obligation: a user has one chat.
   */
  oweBlock(obligation: TelegramOwedBlock): Promise<void>;
  /** A bounded page by userId, strictly after the supplied key (which need not still exist). */
  owedBlocks(limit: number, afterUserId?: string): Promise<TelegramOwedBlock[]>;
  /** Independent suppression lookup, including obligations outside the current recovery page. */
  owedBlock(userId: string): Promise<TelegramOwedBlock | null>;
  /** Clears the obligation of this connection, only while it is still the recorded one. */
  clearOwedBlock(obligation: TelegramOwedBlock): Promise<boolean>;
  /** Writes the settings of a link that still exists; false when it is gone. */
  updateSettings(input: TelegramLinkSettingsUpdate): Promise<boolean>;
  /** Unblocked links with the digest on whose next time is at or before `now`, oldest first. */
  dueDigests(now: Date, limit: number): Promise<TelegramLinkRecord[]>;
  /**
   * Moves the digest on, only while the link still has `expectedNextAt`, and records it as last done
   * at `now`. False when another tick moved it first, so two ticks add one digest.
   */
  moveDigest(input: { userId: string; expectedNextAt: Date; nextNextAt: Date; now: Date }): Promise<boolean>;
}

/** Queued messages. Claimed with one `FOR UPDATE SKIP LOCKED` statement, like the e-mail schedule. */
export interface ITelegramDeliveryRepository {
  /** One row per notification; a repeat is ignored. */
  queueNotifications(rows: ReadonlyArray<NewTelegramNotification>): Promise<void>;
  /** One DUE digest row for the user's period. */
  queueDigest(row: NewTelegramDigest): Promise<void>;
  /**
   * Deletes the user's digests that still wait to be sent, and answers the earliest start of their periods, or null
   * when none waited: the digest queued next covers them.
   */
  dropWaitingDigests(userId: string): Promise<Date | null>;
  /** Deletes the user's `DIGEST` rows created before `before`; answers how many went. */
  deleteOldDigests(userId: string, before: Date): Promise<number>;
  claimDue(now: Date, limit: number, kinds: ReadonlyArray<TelegramDeliveryKind>): Promise<TelegramDeliveryRow[]>;
  /** The user's state and the notification of a row; `notification` is null for a `DIGEST` row. */
  content(row: TelegramDeliveryRow): Promise<TelegramDeliveryContent>;
  settle(id: string, end: TelegramDeliveryEnd, now: Date): Promise<void>;
  retryAt(id: string, dueAt: Date, error: string): Promise<void>;
  /** Like `retryAt`, but gives back the attempt the claim counted: nothing was wrong with this message. */
  release(id: string, dueAt: Date, error: string): Promise<void>;
}

/** Private to `TelegramCoreModule`: a repository token is never exported. */
export const TELEGRAM_LINK_REPOSITORY = Symbol('TELEGRAM_LINK_REPOSITORY');
export const TELEGRAM_DELIVERY_REPOSITORY = Symbol('TELEGRAM_DELIVERY_REPOSITORY');

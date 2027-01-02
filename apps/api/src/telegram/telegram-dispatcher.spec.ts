import { Logger } from '@nestjs/common';
import type { EmailAvailability } from '../email/email-availability';
import type { NotificationPreferencesService } from '../notifications/notification-preferences.service';
import type { PermissionService } from '../permissions/permission.service';
import type { TelegramDeliveryService } from './telegram-delivery.service';
import type { TelegramConnections } from './telegram-connections';
import type { TelegramDigestScheduler } from './telegram-digest.scheduler';
import type {
  TelegramDigestBuilder,
  TelegramDigestLink,
  TelegramDigestPeriod,
} from './telegram-digest.builder';
import type {
  TelegramDeliveryContent,
  TelegramDeliveryEnd,
  TelegramDeliveryKind,
  TelegramDeliveryRow,
  TelegramLinkRecord,
  TelegramNotificationContent,
  TelegramOwedBlock,
} from './domain/telegram.domain';
import { TelegramClient, TelegramError, type TelegramFailure } from './telegram-client';
import { OWED_BLOCK_MAX, TelegramDispatcher } from './telegram-dispatcher';

const T0 = new Date('2027-03-01T10:00:00Z');
const WEB = 'https://koda.test';
const CHAT_ID = '4242';
/** The connection version of `linkRecord()`: the link is older than the first tick. */
const LINKED_AT = new Date(T0.getTime() - 60_000);

const row = (over: Partial<TelegramDeliveryRow> = {}): TelegramDeliveryRow => ({
  id: 'd1',
  userId: 'u1',
  kind: 'NOTIFICATION',
  notificationId: 'n1',
  periodStart: null,
  periodEnd: null,
  status: 'SENDING',
  skipReason: null,
  attempts: 1,
  dueAt: new Date(T0.getTime() - 1000),
  lockedUntil: null,
  lastError: null,
  sentAt: null,
  createdAt: new Date(T0.getTime() - 2000),
  ...over,
});

const note = (over: Partial<TelegramNotificationContent> = {}): TelegramNotificationContent => ({
  projectId: 'p1',
  category: 'FLEET_NEEDS_YOU',
  title: 'Needs you',
  body: 'Approve the pause',
  link: '/notifications',
  readAt: null,
  ...over,
});

const linkRecord = (over: Partial<TelegramLinkRecord> = {}): TelegramLinkRecord => ({
  userId: 'u1',
  chatId: CHAT_ID,
  chatName: '@ann',
  linkedAt: LINKED_AT,
  blockedAt: null,
  minimalText: false,
  digestEnabled: true,
  digestTime: '08:00',
  timezone: 'Asia/Singapore',
  digestNextAt: null,
  digestLastAt: null,
  ...over,
});

const telegramError = (failure: TelegramFailure): TelegramError => new TelegramError(failure, 'sendMessage');

/** What the digest builder answers: one line and the address of the app, enough to tell a digest from a notification. */
const DIGEST_TEXT = `koda digest, 2026-12-30\n\n${WEB}/`;

const PERIOD_START = new Date('2026-12-29T08:00:00Z');
const PERIOD_END = new Date('2026-12-30T08:00:00Z');

/** A claimed `DIGEST` row: no notification, and the period the builder covers. */
const digestRow = (over: Partial<TelegramDeliveryRow> = {}): TelegramDeliveryRow => row({
  kind: 'DIGEST',
  notificationId: null,
  periodStart: PERIOD_START,
  periodEnd: PERIOD_END,
  ...over,
});

interface SetupOptions {
  configured?: boolean;
  sweepEnabled?: boolean;
  /**
   * The durable block obligations, shared by two dispatchers to stand for a restart: a new dispatcher
   * builds an empty memory map and reads this store back.
   */
  obligations?: Map<string, TelegramOwedBlock>;
}

function setup(options: SetupOptions = {}) {
  const obligations = options.obligations ?? new Map<string, TelegramOwedBlock>();
  const deliveries = {
    claimDue: vi.fn(async (
      _now: Date,
      _limit: number,
      _kinds: readonly TelegramDeliveryKind[],
    ): Promise<TelegramDeliveryRow[]> => []),
    content: vi.fn(async (_row: TelegramDeliveryRow): Promise<TelegramDeliveryContent> => ({
      userDisabled: false,
      notification: note(),
    })),
    settle: vi.fn(async (_id: string, _end: TelegramDeliveryEnd, _now: Date): Promise<void> => undefined),
    retryAt: vi.fn(async (_id: string, _dueAt: Date, _error: string): Promise<void> => undefined),
    release: vi.fn(async (_id: string, _dueAt: Date, _error: string): Promise<void> => undefined),
  };
  const connections = {
    find: vi.fn(async (_userId: string): Promise<TelegramLinkRecord | null> => linkRecord()),
    block: vi.fn(async (
      _userId: string,
      _chatId: string,
      _now: Date,
      _linkedAt?: Date,
    ): Promise<boolean> => true),
    oweBlock: vi.fn(async (obligation: TelegramOwedBlock): Promise<void> => {
      obligations.set(obligation.userId, obligation);
    }),
    owedBlocks: vi.fn(async (limit?: number, afterUserId?: string): Promise<TelegramOwedBlock[]> =>
      [...obligations.values()]
        .sort((a, b) => a.userId.localeCompare(b.userId))
        .filter((item) => afterUserId === undefined || item.userId > afterUserId)
        .slice(0, limit)),
    owedBlock: vi.fn(async (userId: string): Promise<TelegramOwedBlock | null> =>
      obligations.get(userId) ?? null),
    clearOwedBlock: vi.fn(async (obligation: TelegramOwedBlock): Promise<boolean> =>
      obligations.delete(obligation.userId)),
  };
  const preferences = {
    telegramAllowedUserIds: vi.fn(async (userIds: readonly string[]) => new Set(userIds)),
  };
  const client = {
    configured: options.configured ?? true,
    sendMessage: vi.fn(async (_chatId: string, _text: string): Promise<void> => undefined),
  };
  const email = { webUrl: vi.fn((path: string) => `${WEB}${path}`) };
  const digestScheduler = {
    scheduleDue: vi.fn(async (_now: Date): Promise<void> => undefined),
  };
  const digestBuilder = {
    build: vi.fn(async (_link: TelegramDigestLink, _period: TelegramDigestPeriod): Promise<string> => DIGEST_TEXT),
  };

  const permissions = { effectiveKeys: vi.fn(async (): Promise<ReadonlySet<string>> => new Set(['project.read'])) };
  const dispatcher = new TelegramDispatcher(
    deliveries as unknown as TelegramDeliveryService,
    connections as unknown as TelegramConnections,
    preferences as unknown as NotificationPreferencesService,
    client as unknown as TelegramClient,
    email as unknown as EmailAvailability,
    { sweepEnabled: options.sweepEnabled ?? false },
    digestScheduler as unknown as TelegramDigestScheduler,
    digestBuilder as unknown as TelegramDigestBuilder,
    permissions as unknown as PermissionService,
  );
  return {
    dispatcher,
    deliveries,
    connections,
    preferences,
    client,
    email,
    digestScheduler,
    digestBuilder,
    permissions,
    obligations,
  };
}

/** A dispatcher whose next tick claims `rows` and whose every collaborator answers happily. */
function setupWith(rows: TelegramDeliveryRow[], options: SetupOptions = {}) {
  const context = setup(options);
  context.deliveries.claimDue.mockResolvedValue(rows);
  return context;
}

/** The text of the one message sent so far; empty when nothing was sent. */
function sentText(client: { sendMessage: { mock: { calls: Array<[string, string]> } } }): string {
  return client.sendMessage.mock.calls[0]?.[1] ?? '';
}

describe('TelegramDispatcher (operator-telegram US-007)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('AC-3: a notification without a body is sent as two lines', async () => {
    const { dispatcher, deliveries, client } = setupWith([row()]);
    deliveries.content.mockResolvedValue({ userDisabled: false, notification: note({ body: null }) });

    await dispatcher.tick(T0);

    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(client.sendMessage).toHaveBeenCalledWith(CHAT_ID, `Needs you\n${WEB}/notifications`);
    expect(sentText(client)).toBe(`Needs you\n${WEB}/notifications`);
    expect(sentText(client).split('\n')).toHaveLength(2);
  });

  it('US-007: a notification with a body is sent as title, body and the absolute link on three lines', async () => {
    const { dispatcher, client } = setupWith([row()]);

    await dispatcher.tick(T0);

    expect(sentText(client)).toBe(`Needs you\nApprove the pause\n${WEB}/notifications`);
    expect(sentText(client).split('\n')).toHaveLength(3);
  });

  it('AC-4: minimal text is the fixed first line and the notifications address, and holds no title', async () => {
    const { dispatcher, connections, client } = setupWith([row()]);
    connections.find.mockResolvedValue(linkRecord({ minimalText: true }));

    await dispatcher.tick(T0);

    expect(sentText(client)).toBe(`koda needs you: 1 notification\n${WEB}/notifications`);
    expect(sentText(client)).not.toContain('Needs you');
  });

  it('AC-5: a row of a read notification is SKIPPED with the reason READ', async () => {
    const { dispatcher, deliveries, client } = setupWith([row()]);
    deliveries.content.mockResolvedValue({
      userDisabled: false,
      notification: note({ readAt: new Date(T0.getTime() - 1000) }),
    });

    await dispatcher.tick(T0);

    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(deliveries.settle).toHaveBeenCalledWith('d1', { status: 'SKIPPED', reason: 'READ' }, T0);
  });

  it('AC-6: a row of a disabled user whose notification was read is SKIPPED with the reason USER_DISABLED', async () => {
    const { dispatcher, deliveries, client } = setupWith([row()]);
    deliveries.content.mockResolvedValue({
      userDisabled: true,
      notification: note({ readAt: new Date(T0.getTime() - 1000) }),
    });

    await dispatcher.tick(T0);

    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(deliveries.settle).toHaveBeenCalledWith('d1', { status: 'SKIPPED', reason: 'USER_DISABLED' }, T0);
  });

  it('AC-7: a row of a user whose link was blocked is SKIPPED with the reason NOT_CONNECTED', async () => {
    const { dispatcher, deliveries, connections, client } = setupWith([row()]);
    connections.find.mockResolvedValue(linkRecord({ blockedAt: new Date(T0.getTime() - 1000) }));

    await dispatcher.tick(T0);

    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(deliveries.settle).toHaveBeenCalledWith('d1', { status: 'SKIPPED', reason: 'NOT_CONNECTED' }, T0);
  });

  it('US-007: a row of a user without a link is SKIPPED with the reason NOT_CONNECTED', async () => {
    const { dispatcher, deliveries, connections, client } = setupWith([row()]);
    connections.find.mockResolvedValue(null);

    await dispatcher.tick(T0);

    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(deliveries.settle).toHaveBeenCalledWith('d1', { status: 'SKIPPED', reason: 'NOT_CONNECTED' }, T0);
  });

  it('AC-8: a row whose category was switched off for Telegram since is SKIPPED with the reason CATEGORY_OFF', async () => {
    const { dispatcher, deliveries, preferences, client } = setupWith([row()]);
    preferences.telegramAllowedUserIds.mockResolvedValue(new Set<string>());

    await dispatcher.tick(T0);

    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(preferences.telegramAllowedUserIds).toHaveBeenCalledWith(['u1'], 'FLEET_NEEDS_YOU');
    expect(deliveries.settle).toHaveBeenCalledWith('d1', { status: 'SKIPPED', reason: 'CATEGORY_OFF' }, T0);
  });

  it('US-007: a sent row is settled as SENT', async () => {
    const { dispatcher, deliveries } = setupWith([row()]);

    await dispatcher.tick(T0);

    expect(deliveries.settle).toHaveBeenCalledWith('d1', { status: 'SENT' }, T0);
  });

  it('a user who can no longer read the project gets nothing: the row is skipped with NO_ACCESS', async () => {
    const { dispatcher, deliveries, client, permissions } = setupWith([row()]);
    permissions.effectiveKeys.mockResolvedValue(new Set());

    await dispatcher.tick(T0);

    expect(permissions.effectiveKeys).toHaveBeenCalledWith({ type: 'USER', id: 'u1' }, { projectId: 'p1' });
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(deliveries.settle).toHaveBeenCalledWith('d1', { status: 'SKIPPED', reason: 'NO_ACCESS' }, T0);
  });

  it('a fleet health notice to somebody who is no global admin any more is skipped', async () => {
    const { dispatcher, deliveries, client, permissions } = setupWith([row()]);
    deliveries.content.mockResolvedValue({ userDisabled: false, notification: note({ projectId: null, category: 'FLEET_HEALTH' }) });
    permissions.effectiveKeys.mockResolvedValue(new Set());

    await dispatcher.tick(T0);

    expect(permissions.effectiveKeys).toHaveBeenCalledWith({ type: 'USER', id: 'u1' }, 'global');
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(deliveries.settle).toHaveBeenCalledWith('d1', { status: 'SKIPPED', reason: 'NO_ACCESS' }, T0);
  });

  it('a reminder is sent without asking for access', async () => {
    const { dispatcher, deliveries, client, permissions } = setupWith([row()]);
    deliveries.content.mockResolvedValue({ userDisabled: false, notification: note({ projectId: null, category: 'REMINDERS' }) });

    await dispatcher.tick(T0);

    expect(permissions.effectiveKeys).not.toHaveBeenCalled();
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('AC-9: the failure refused settles the row as FAILED and blocks the link for that chat', async () => {
    const { dispatcher, deliveries, connections, client } = setupWith([row()]);
    client.sendMessage.mockRejectedValue(telegramError({ kind: 'refused' }));

    await dispatcher.tick(T0);

    expect(deliveries.settle).toHaveBeenCalledWith(
      'd1',
      { status: 'FAILED', reason: 'telegram sendMessage: refused' },
      T0,
    );
    expect(connections.block).toHaveBeenCalledWith('u1', CHAT_ID, T0, LINKED_AT);
  });

  it('US-007: the failure rejected settles the row as FAILED without a block', async () => {
    const { dispatcher, deliveries, connections, client } = setupWith([row()]);
    client.sendMessage.mockRejectedValue(telegramError({ kind: 'rejected' }));

    await dispatcher.tick(T0);

    expect(deliveries.settle).toHaveBeenCalledWith(
      'd1',
      { status: 'FAILED', reason: 'telegram sendMessage: rejected' },
      T0,
    );
    expect(connections.block).not.toHaveBeenCalled();
  });

  it('AC-10: the failure rate_limited with 7 seconds retries both claimed rows 7 seconds after now and sends once', async () => {
    const rows = [row({ id: 'd1' }), row({ id: 'd2', userId: 'u2', notificationId: 'n2' })];
    const { dispatcher, deliveries, client } = setupWith(rows);
    client.sendMessage.mockRejectedValue(telegramError({ kind: 'rate_limited', retryAfterSec: 7 }));

    await dispatcher.tick(T0);

    const dueAt = new Date(T0.getTime() + 7000);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(deliveries.retryAt).toHaveBeenCalledTimes(2);
    expect(deliveries.retryAt).toHaveBeenCalledWith('d1', dueAt, 'telegram sendMessage: rate_limited');
    expect(deliveries.retryAt).toHaveBeenCalledWith('d2', dueAt, 'rate_limited');
    expect(deliveries.settle).not.toHaveBeenCalled();
  });

  it('after a rate limit nothing is claimed until the time Telegram asked for has passed', async () => {
    const { dispatcher, deliveries, client } = setupWith([row()]);
    client.sendMessage.mockRejectedValue(telegramError({ kind: 'rate_limited', retryAfterSec: 30 }));

    await dispatcher.tick(T0);
    await dispatcher.tick(new Date(T0.getTime() + 5_000));
    await dispatcher.tick(new Date(T0.getTime() + 29_000));
    expect(deliveries.claimDue).toHaveBeenCalledTimes(1);

    await dispatcher.tick(new Date(T0.getTime() + 30_000));
    expect(deliveries.claimDue).toHaveBeenCalledTimes(2);
  });

  it('a refused bot token fails no message: the claimed rows go back without an attempt and sending pauses', async () => {
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    // The second row is on its last attempt: an outage of the bot must not use it up.
    const rows = [row({ id: 'd1' }), row({ id: 'd2', userId: 'u2', notificationId: 'n2', attempts: 5 })];
    const { dispatcher, deliveries, connections, client } = setupWith(rows);
    client.sendMessage.mockRejectedValue(telegramError({ kind: 'bot_refused' }));

    await dispatcher.tick(T0);

    const dueAt = new Date(T0.getTime() + 60_000);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(deliveries.release.mock.calls).toEqual([
      ['d1', dueAt, 'telegram sendMessage: bot_refused'],
      ['d2', dueAt, 'telegram sendMessage: bot_refused'],
    ]);
    expect(deliveries.settle).not.toHaveBeenCalled();
    expect(deliveries.retryAt).not.toHaveBeenCalled();
    expect(connections.block).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('TELEGRAM_BOT_TOKEN'));

    await dispatcher.tick(new Date(T0.getTime() + 5_000));
    expect(deliveries.claimDue).toHaveBeenCalledTimes(1);
    await dispatcher.tick(dueAt);
    expect(deliveries.claimDue).toHaveBeenCalledTimes(2);
  });

  it('a message that is given up leaves a warning', async () => {
    const warned = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { dispatcher, client } = setupWith([row()]);
    client.sendMessage.mockRejectedValue(telegramError({ kind: 'rejected' }));

    await dispatcher.tick(T0);

    expect(warned).toHaveBeenCalledWith(expect.stringContaining('telegram d1 was given up'));
  });

  it('AC-11: the failure unavailable on the first attempt retries the row 2 minutes after now', async () => {
    const { dispatcher, deliveries, client } = setupWith([row({ attempts: 1 })]);
    client.sendMessage.mockRejectedValue(telegramError({ kind: 'unavailable' }));

    await dispatcher.tick(T0);

    expect(deliveries.retryAt).toHaveBeenCalledWith(
      'd1',
      new Date(T0.getTime() + 2 * 60_000),
      'telegram sendMessage: unavailable',
    );
    expect(deliveries.settle).not.toHaveBeenCalled();
  });

  it('US-007: the failure unavailable on the second attempt retries the row 4 minutes after now', async () => {
    const { dispatcher, deliveries, client } = setupWith([row({ attempts: 2 })]);
    client.sendMessage.mockRejectedValue(telegramError({ kind: 'unavailable' }));

    await dispatcher.tick(T0);

    expect(deliveries.retryAt).toHaveBeenCalledWith(
      'd1',
      new Date(T0.getTime() + 4 * 60_000),
      'telegram sendMessage: unavailable',
    );
  });

  it('AC-12: the failure unavailable on the fifth attempt settles the row as FAILED', async () => {
    const { dispatcher, deliveries, client } = setupWith([row({ attempts: 5 })]);
    client.sendMessage.mockRejectedValue(telegramError({ kind: 'unavailable' }));

    await dispatcher.tick(T0);

    expect(deliveries.retryAt).not.toHaveBeenCalled();
    expect(deliveries.settle).toHaveBeenCalledWith(
      'd1',
      { status: 'FAILED', reason: 'telegram sendMessage: unavailable' },
      T0,
    );
  });

  it('US-007: a rate_limited row on its fifth attempt is FAILED and the tick still ends', async () => {
    const rows = [row({ id: 'd1', attempts: 5 }), row({ id: 'd2', attempts: 1 })];
    const { dispatcher, deliveries, client } = setupWith(rows);
    client.sendMessage.mockRejectedValue(telegramError({ kind: 'rate_limited', retryAfterSec: 7 }));

    await dispatcher.tick(T0);

    expect(deliveries.settle).toHaveBeenCalledWith(
      'd1',
      { status: 'FAILED', reason: 'telegram sendMessage: rate_limited' },
      T0,
    );
    expect(deliveries.retryAt).toHaveBeenCalledWith('d2', new Date(T0.getTime() + 7000), 'rate_limited');
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('US-007: an error that is not a TelegramError is retried like unavailable', async () => {
    const { dispatcher, deliveries, client } = setupWith([row({ attempts: 1 })]);
    client.sendMessage.mockRejectedValue(new Error('socket hang up'));

    await dispatcher.tick(T0);

    expect(deliveries.retryAt).toHaveBeenCalledWith('d1', new Date(T0.getTime() + 2 * 60_000), 'socket hang up');
  });

  it('AC-13: when the notification of the first row cannot be read the second row is still sent', async () => {
    const rows = [row({ id: 'd1', notificationId: 'n1' }), row({ id: 'd2', notificationId: 'n2' })];
    const { dispatcher, deliveries, client } = setupWith(rows);
    deliveries.content.mockImplementation(async (claimed: TelegramDeliveryRow) => {
      if (claimed.notificationId === 'n1') throw new Error('notification read failed');
      return { userDisabled: false, notification: note({ title: 'Second' }) };
    });

    await dispatcher.tick(T0);

    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(sentText(client)).toContain('Second');
    expect(deliveries.settle).toHaveBeenCalledWith('d2', { status: 'SENT' }, T0);
    expect(deliveries.retryAt).toHaveBeenCalledWith(
      'd1',
      new Date(T0.getTime() + 2 * 60_000),
      'notification read failed',
    );
  });

  it('US-007: a row whose text cannot be built is FAILED on its fifth attempt', async () => {
    const { dispatcher, deliveries, client } = setupWith([row({ attempts: 5 })]);
    deliveries.content.mockRejectedValue(new Error('notification read failed'));

    await dispatcher.tick(T0);

    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(deliveries.settle).toHaveBeenCalledWith(
      'd1',
      { status: 'FAILED', reason: 'notification read failed' },
      T0,
    );
  });

  it('AC-14: when settle rejects for the first row the second row is still sent', async () => {
    const rows = [row({ id: 'd1' }), row({ id: 'd2', notificationId: 'n2' })];
    const { dispatcher, deliveries, client } = setupWith(rows);
    deliveries.settle.mockImplementation(async (id: string) => {
      if (id === 'd1') throw new Error('settle failed');
    });

    await dispatcher.tick(T0);

    expect(client.sendMessage).toHaveBeenCalledTimes(2);
    expect(deliveries.settle).toHaveBeenCalledWith('d2', { status: 'SENT' }, T0);
    // The row is not left waiting for its two-minute lock: it goes back like `unavailable`.
    expect(deliveries.retryAt).toHaveBeenCalledWith(
      'd1',
      new Date(T0.getTime() + 2 * 60_000),
      'settle failed',
    );
  });

  it('AC-14: a settle that rejects puts the row back with the unavailable backoff of its attempt', async () => {
    const { dispatcher, deliveries } = setupWith([row({ attempts: 2 })]);
    deliveries.settle.mockRejectedValueOnce(new Error('settle failed'));

    await dispatcher.tick(T0);

    expect(deliveries.retryAt).toHaveBeenCalledWith(
      'd1',
      new Date(T0.getTime() + 4 * 60_000),
      'settle failed',
    );
  });

  it('AC-14: a settle that rejects on the fifth attempt settles the row FAILED instead of retrying it', async () => {
    const { dispatcher, deliveries } = setupWith([row({ attempts: 5 })]);
    deliveries.settle.mockRejectedValueOnce(new Error('settle failed'));

    await dispatcher.tick(T0);

    expect(deliveries.retryAt).not.toHaveBeenCalled();
    expect(deliveries.settle).toHaveBeenLastCalledWith(
      'd1',
      { status: 'FAILED', reason: 'settle failed' },
      T0,
    );
  });

  it('AC-14: when even that FAILED settle rejects the tick is logged and the rows after it still go', async () => {
    const rows = [row({ id: 'd1', attempts: 5 }), row({ id: 'd2', notificationId: 'n2' })];
    const { dispatcher, deliveries, client } = setupWith(rows);
    deliveries.settle.mockImplementation(async (id: string) => {
      if (id === 'd1') throw new Error('store down');
    });

    await dispatcher.tick(T0);

    expect(client.sendMessage).toHaveBeenCalledTimes(2);
    expect(deliveries.retryAt).not.toHaveBeenCalled();
    expect(deliveries.settle).toHaveBeenCalledWith('d1', { status: 'FAILED', reason: 'store down' }, T0);
    expect(deliveries.settle).toHaveBeenCalledWith('d2', { status: 'SENT' }, T0);
  });

  it('AC-9: a refused chat whose link cannot be blocked is FAILED, and the rows after it for that chat are skipped', async () => {
    const rows = [row({ id: 'd1', attempts: 1 }), row({ id: 'd2', notificationId: 'n2' })];
    const { dispatcher, deliveries, connections, client } = setupWith(rows);
    client.sendMessage.mockRejectedValueOnce(telegramError({ kind: 'refused' }));
    connections.block.mockRejectedValue(new Error('link write failed'));

    await dispatcher.tick(T0);

    // The message is not tried again: the link is what failed to be written, not the send.
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(deliveries.settle).toHaveBeenCalledWith(
      'd1',
      { status: 'FAILED', reason: 'telegram sendMessage: refused' },
      T0,
    );
    expect(deliveries.retryAt).not.toHaveBeenCalled();
    // The block is still owed, so the chat stays unreachable for the rows behind it, in this tick.
    expect(deliveries.settle).toHaveBeenCalledWith('d2', { status: 'SKIPPED', reason: 'NOT_CONNECTED' }, T0);
  });

  it('AC-9: the owed block is retried on its own on the next tick, and lands without another send', async () => {
    const { dispatcher, deliveries, connections, client } = setupWith([row({ id: 'd1' })]);
    client.sendMessage.mockRejectedValue(telegramError({ kind: 'refused' }));
    connections.block.mockRejectedValueOnce(new Error('link write failed'));

    await dispatcher.tick(T0);
    expect(connections.block).toHaveBeenCalledTimes(1);

    const later = new Date(T0.getTime() + 5_000);
    deliveries.claimDue.mockResolvedValue([]);
    await dispatcher.tick(later);

    // The block is retried before any row is claimed, with the tick's own clock.
    expect(connections.block).toHaveBeenCalledTimes(2);
    expect(connections.block).toHaveBeenLastCalledWith('u1', CHAT_ID, later, LINKED_AT);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);

    // The write landed, so the obligation is gone: no later tick blocks the chat again.
    await dispatcher.tick(new Date(later.getTime() + 5_000));
    expect(connections.block).toHaveBeenCalledTimes(2);
  });

  it('AC-9: while the block still cannot be written the chat keeps sending nothing', async () => {
    const { dispatcher, deliveries, connections, client } = setupWith([row({ id: 'd1' })]);
    client.sendMessage.mockRejectedValueOnce(telegramError({ kind: 'refused' }));
    connections.block.mockRejectedValue(new Error('link write failed'));

    await dispatcher.tick(T0);

    deliveries.claimDue.mockResolvedValue([row({ id: 'd2', notificationId: 'n2', attempts: 1 })]);
    await dispatcher.tick(new Date(T0.getTime() + 5_000));

    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(connections.block).toHaveBeenCalledTimes(2);
    expect(deliveries.settle).toHaveBeenCalledWith('d2', { status: 'SKIPPED', reason: 'NOT_CONNECTED' }, new Date(T0.getTime() + 5_000));
  });

  it('AC-9: a new connection of the same user is not held back by the block owed for the old chat', async () => {
    const { dispatcher, deliveries, connections, client } = setupWith([row({ id: 'd1' })]);
    client.sendMessage.mockRejectedValueOnce(telegramError({ kind: 'refused' }));
    connections.block.mockRejectedValue(new Error('link write failed'));

    await dispatcher.tick(T0);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);

    const later = new Date(T0.getTime() + 5_000);
    deliveries.claimDue.mockResolvedValue([row({ id: 'd2', notificationId: 'n2', attempts: 1 })]);
    connections.find.mockResolvedValue(linkRecord({ chatId: '9999' }));
    await dispatcher.tick(later);

    expect(client.sendMessage).toHaveBeenCalledTimes(2);
    expect(client.sendMessage).toHaveBeenLastCalledWith('9999', expect.any(String));
    expect(deliveries.settle).toHaveBeenCalledWith('d2', { status: 'SENT' }, later);
  });

  it('B1: a refusal whose block could not be written is stored durably, so a restart still suppresses that chat', async () => {
    const first = setupWith([row({ id: 'd1' })]);
    first.client.sendMessage.mockRejectedValue(telegramError({ kind: 'refused' }));
    first.connections.block.mockRejectedValue(new Error('link write failed'));

    await first.dispatcher.tick(T0);

    expect(first.connections.oweBlock).toHaveBeenCalledWith({
      userId: 'u1',
      chatId: CHAT_ID,
      linkedAt: LINKED_AT,
    });
    expect(first.obligations.get('u1')).toEqual({
      userId: 'u1',
      chatId: CHAT_ID,
      linkedAt: LINKED_AT,
    });

    // A restart: a new dispatcher with an empty memory map, over the same links store.
    const later = new Date(T0.getTime() + 5_000);
    const restarted = setupWith([row({ id: 'd2', notificationId: 'n2' })], {
      obligations: first.obligations,
    });
    restarted.connections.block.mockRejectedValue(new Error('link write failed'));

    await restarted.dispatcher.tick(later);

    // The stored refusal is read back and retried, and the chat still gets nothing.
    expect(restarted.connections.block).toHaveBeenCalledWith('u1', CHAT_ID, later, LINKED_AT);
    expect(restarted.client.sendMessage).not.toHaveBeenCalled();
    expect(restarted.deliveries.settle).toHaveBeenCalledWith(
      'd2',
      { status: 'SKIPPED', reason: 'NOT_CONNECTED' },
      later,
    );
  });

  it('B1: a restart blocks the stored obligation on its first tick and clears it', async () => {
    const first = setupWith([row({ id: 'd1' })]);
    first.client.sendMessage.mockRejectedValue(telegramError({ kind: 'refused' }));
    first.connections.block.mockRejectedValue(new Error('link write failed'));
    await first.dispatcher.tick(T0);

    const later = new Date(T0.getTime() + 5_000);
    const restarted = setup({ obligations: first.obligations });
    await restarted.dispatcher.tick(later);

    expect(restarted.connections.block).toHaveBeenCalledWith('u1', CHAT_ID, later, LINKED_AT);
    expect(restarted.connections.clearOwedBlock).toHaveBeenCalledWith({
      userId: 'u1',
      chatId: CHAT_ID,
      linkedAt: LINKED_AT,
    });
    expect(first.obligations.size).toBe(0);

    // The obligation landed, so a later tick of the same process blocks nothing again.
    restarted.connections.block.mockClear();
    await restarted.dispatcher.tick(new Date(later.getTime() + 5_000));
    expect(restarted.connections.block).not.toHaveBeenCalled();
  });

  it('D-3: a failed per-delivery suppression lookup never sends that row', async () => {
    const { dispatcher, connections, deliveries, client } = setupWith([row()]);
    connections.owedBlock.mockRejectedValue(new Error('suppression read failed'));
    await dispatcher.tick(T0);
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(deliveries.retryAt).toHaveBeenCalledWith('d1', expect.any(Date), 'suppression read failed');
  });

  it('D-2: a failed durable read after restart prevents claiming or sending until it recovers', async () => {
    const { dispatcher, connections, deliveries, client } = setupWith([row()]);
    connections.owedBlocks.mockRejectedValueOnce(new Error('store read failed'));

    await dispatcher.tick(T0);

    expect(deliveries.claimDue).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();
    await dispatcher.tick(T0);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('D-2: a memory-only refusal is persisted on a later tick even while blocking keeps failing', async () => {
    const { dispatcher, connections, deliveries, client, obligations } = setupWith([row()]);
    client.sendMessage.mockRejectedValueOnce(telegramError({ kind: 'refused' }));
    connections.block.mockRejectedValue(new Error('block failed'));
    connections.oweBlock.mockRejectedValueOnce(new Error('store down'));
    await dispatcher.tick(T0);
    expect(obligations.size).toBe(0);

    deliveries.claimDue.mockResolvedValue([]);
    await dispatcher.tick(T0);

    expect(obligations.get('u1')).toEqual({ userId: 'u1', chatId: CHAT_ID, linkedAt: LINKED_AT });
    const restarted = setupWith([row()], { obligations });
    restarted.connections.block.mockRejectedValue(new Error('block failed'));
    await restarted.dispatcher.tick(T0);
    expect(restarted.client.sendMessage).not.toHaveBeenCalled();
  });

  it('D-3: durable recovery is bounded and advances past failures while suppression covers unvisited users', async () => {
    const obligations = new Map(Array.from({ length: OWED_BLOCK_MAX + 1 }, (_, index) => {
      const userId = `u${String(index).padStart(4, '0')}`;
      return [userId, { userId, chatId: CHAT_ID, linkedAt: LINKED_AT }] as const;
    }));
    const { dispatcher, connections, deliveries, client } = setupWith([
      row({ id: 'refused', userId: 'u0500' }),
      row({ id: 'fresh', userId: 'fresh' }),
    ], { obligations });
    connections.block.mockRejectedValue(new Error('block failed'));

    await dispatcher.tick(T0);

    expect(connections.block.mock.calls.length).toBeLessThanOrEqual(20);
    expect(connections.owedBlocks).toHaveBeenCalledWith(20, undefined);
    expect(deliveries.settle).toHaveBeenCalledWith('refused', { status: 'SKIPPED', reason: 'NOT_CONNECTED' }, T0);
    expect(deliveries.settle).toHaveBeenCalledWith('fresh', { status: 'SENT' }, T0);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    deliveries.claimDue.mockResolvedValue([]);
    for (let index = 0; index < 26; index += 1) await dispatcher.tick(T0);
    const retried = connections.block.mock.calls.map(([userId]) => userId);
    expect(new Set(retried).size).toBe(OWED_BLOCK_MAX + 1);
    expect(retried.filter((userId) => userId === 'u0000')).toHaveLength(2);
    expect(connections.block.mock.calls.length).toBeLessThanOrEqual(27 * 20);
  });

  it('D-2: a refused connection remains suppressed after durable eviction in the same batch', async () => {
    const refusedRows = Array.from({ length: OWED_BLOCK_MAX + 1 }, (_, index) =>
      row({ id: `d${index}`, userId: `u${index}`, notificationId: `n${index}` }));
    refusedRows.push(row({ id: 'repeat', userId: 'u0' }));
    const { dispatcher, deliveries, connections, client, obligations } = setupWith(refusedRows);
    client.sendMessage.mockRejectedValue(telegramError({ kind: 'refused' }));
    connections.block.mockRejectedValue(new Error('link write failed'));

    await dispatcher.tick(T0);

    expect(client.sendMessage).toHaveBeenCalledTimes(OWED_BLOCK_MAX + 1);
    // Not one refusal was dropped: the oldest made room in the links store, not in the bin.
    expect(obligations.size).toBe(OWED_BLOCK_MAX + 1);

    // The cap did not stop the queue: a connection nobody refused is still served.
    const later = new Date(T0.getTime() + 5_000);
    deliveries.claimDue.mockResolvedValue([
      row({ id: 'fresh', userId: 'u-fresh', notificationId: 'n-fresh' }),
    ]);
    client.sendMessage.mockResolvedValue(undefined);

    await dispatcher.tick(later);

    expect(client.sendMessage).toHaveBeenLastCalledWith(CHAT_ID, expect.any(String));
    expect(deliveries.settle).toHaveBeenLastCalledWith('fresh', { status: 'SENT' }, later);
  });

  it('B1: when a refusal can be stored nowhere, sends stop until the obligations drain', async () => {
    const refusedRows = Array.from({ length: OWED_BLOCK_MAX + 1 }, (_, index) =>
      row({ id: `d${index}`, userId: `u${index}`, notificationId: `n${index}` }));
    const { dispatcher, deliveries, connections, client } = setupWith(refusedRows);
    client.sendMessage.mockRejectedValue(telegramError({ kind: 'refused' }));
    connections.block.mockRejectedValue(new Error('link write failed'));
    connections.oweBlock.mockRejectedValue(new Error('store down'));

    await dispatcher.tick(T0);

    // Fail closed: the next tick retries the owed blocks and claims nothing.
    const later = new Date(T0.getTime() + 5_000);
    deliveries.claimDue.mockResolvedValue([
      row({ id: 'fresh', userId: 'u-fresh', notificationId: 'n-fresh' }),
    ]);
    client.sendMessage.mockResolvedValue(undefined);
    await dispatcher.tick(later);

    expect(deliveries.claimDue).toHaveBeenCalledTimes(1);
    expect(client.sendMessage).toHaveBeenCalledTimes(OWED_BLOCK_MAX);
    expect(connections.block.mock.calls.length).toBeLessThanOrEqual(OWED_BLOCK_MAX + 20);
    expect(deliveries.retryAt).toHaveBeenCalledWith(`d${OWED_BLOCK_MAX}`, expect.any(Date), 'block recovery full');

    // Once some obligations land there is room to remember new refusals and the queue goes on.
    connections.block.mockResolvedValue(true);
    const after = new Date(T0.getTime() + 10_000);
    await dispatcher.tick(after);

    expect(deliveries.claimDue).toHaveBeenCalledTimes(2);
    expect(deliveries.settle).toHaveBeenLastCalledWith('fresh', { status: 'SENT' }, after);
    expect(connections.block).toHaveBeenLastCalledWith('u39', CHAT_ID, after, LINKED_AT);
  });

  it('B12: the same chat connected again is a new connection and is not blocked or held back', async () => {
    const RECONNECTED_AT = new Date(T0.getTime() + 1_000);
    const { dispatcher, deliveries, connections, client, obligations } = setupWith([row({ id: 'd1' })]);
    client.sendMessage.mockRejectedValueOnce(telegramError({ kind: 'refused' }));
    connections.block.mockRejectedValue(new Error('link write failed'));

    await dispatcher.tick(T0);
    expect(obligations.get('u1')).toEqual({
      userId: 'u1',
      chatId: CHAT_ID,
      linkedAt: LINKED_AT,
    });

    // The user disconnects and connects the same chat again while the block is still owed.
    const later = new Date(T0.getTime() + 5_000);
    connections.find.mockResolvedValue(linkRecord({ chatId: CHAT_ID, linkedAt: RECONNECTED_AT }));
    // The conditional block write matches only the connection that was refused.
    connections.block.mockImplementation(async (
      _userId: string,
      _chatId: string,
      _now: Date,
      linkedAt?: Date,
    ): Promise<boolean> => linkedAt === undefined || linkedAt.getTime() === RECONNECTED_AT.getTime());
    deliveries.claimDue.mockResolvedValue([row({ id: 'd2', notificationId: 'n2' })]);

    await dispatcher.tick(later);

    // The owed block changed no row, so the obligation of the refused connection is dropped...
    expect(connections.block).toHaveBeenLastCalledWith('u1', CHAT_ID, later, LINKED_AT);
    expect(connections.clearOwedBlock).toHaveBeenCalledWith({
      userId: 'u1',
      chatId: CHAT_ID,
      linkedAt: LINKED_AT,
    });
    // ...and the fresh connection, the same chat id or not, is not held back.
    expect(client.sendMessage).toHaveBeenCalledTimes(2);
    expect(client.sendMessage).toHaveBeenLastCalledWith(CHAT_ID, expect.any(String));
    expect(deliveries.settle).toHaveBeenLastCalledWith('d2', { status: 'SENT' }, later);
  });

  it('B12: a stale refusal is not read back from the store as this connection\'s', async () => {
    const RECONNECTED_AT = new Date(T0.getTime() + 1_000);
    const obligations = new Map<string, TelegramOwedBlock>([
      ['u1', { userId: 'u1', chatId: CHAT_ID, linkedAt: LINKED_AT }],
    ]);
    const { dispatcher, deliveries, connections, client } = setupWith(
      [row({ id: 'd2', notificationId: 'n2' })],
      { obligations },
    );
    connections.find.mockResolvedValue(linkRecord({ chatId: CHAT_ID, linkedAt: RECONNECTED_AT }));
    // The block of the refused connection changes no row: the link no longer has that version.
    connections.block.mockResolvedValue(false);

    await dispatcher.tick(T0);

    expect(connections.block).toHaveBeenCalledWith('u1', CHAT_ID, T0, LINKED_AT);
    expect(client.sendMessage).toHaveBeenCalledWith(CHAT_ID, expect.any(String));
    expect(deliveries.settle).toHaveBeenLastCalledWith('d2', { status: 'SENT' }, T0);
  });

  it('AC-12: a rate_limited row fails the rows behind it the claim used up, and retries the rest', async () => {
    const rows = [
      row({ id: 'd1', attempts: 1 }),
      row({ id: 'd2', notificationId: 'n2', attempts: 4 }),
      row({ id: 'd3', notificationId: 'n3', attempts: 5 }),
    ];
    const { dispatcher, deliveries, client } = setupWith(rows);
    client.sendMessage.mockRejectedValue(telegramError({ kind: 'rate_limited', retryAfterSec: 7 }));

    await dispatcher.tick(T0);

    const dueAt = new Date(T0.getTime() + 7000);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(deliveries.retryAt).toHaveBeenCalledWith('d1', dueAt, 'telegram sendMessage: rate_limited');
    expect(deliveries.retryAt).toHaveBeenCalledWith('d2', dueAt, 'rate_limited');
    expect(deliveries.retryAt).toHaveBeenCalledTimes(2);
    expect(deliveries.settle).toHaveBeenCalledWith('d3', { status: 'FAILED', reason: 'rate_limited' }, T0);
  });

  it('US-007, US-009: tick claims at most 20 rows of both kinds at the given time', async () => {
    const { dispatcher, deliveries } = setup();

    await dispatcher.tick(T0);

    expect(deliveries.claimDue).toHaveBeenCalledWith(T0, 20, ['NOTIFICATION', 'DIGEST']);
  });

  it('US-009: a DIGEST row is sent to the chat with the text of the builder for its period', async () => {
    const { dispatcher, deliveries, digestBuilder, client, connections } = setupWith([digestRow()]);
    deliveries.content.mockResolvedValue({ userDisabled: false, notification: null });
    connections.find.mockResolvedValue(linkRecord({ minimalText: true, timezone: 'Asia/Singapore' }));

    await dispatcher.tick(T0);

    expect(digestBuilder.build).toHaveBeenCalledWith(
      { userId: 'u1', timezone: 'Asia/Singapore', minimalText: true },
      { start: PERIOD_START, end: PERIOD_END },
    );
    expect(sentText(client)).toBe(DIGEST_TEXT);
    expect(client.sendMessage).toHaveBeenCalledWith(CHAT_ID, DIGEST_TEXT);
    expect(deliveries.settle).toHaveBeenCalledWith('d1', { status: 'SENT' }, T0);
  });

  it('AC-14: a DIGEST row of a disabled user is SKIPPED as USER_DISABLED without building the text', async () => {
    const { dispatcher, deliveries, digestBuilder, client } = setupWith([digestRow()]);
    deliveries.content.mockResolvedValue({ userDisabled: true, notification: null });

    await dispatcher.tick(T0);

    expect(digestBuilder.build).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(deliveries.settle).toHaveBeenCalledWith('d1', { status: 'SKIPPED', reason: 'USER_DISABLED' }, T0);
  });

  it('AC-14: a DIGEST row of a blocked link is SKIPPED as NOT_CONNECTED without building the text', async () => {
    const { dispatcher, deliveries, digestBuilder, client, connections } = setupWith([digestRow()]);
    deliveries.content.mockResolvedValue({ userDisabled: false, notification: null });
    connections.find.mockResolvedValue(linkRecord({ blockedAt: new Date(T0.getTime() - 1000) }));

    await dispatcher.tick(T0);

    expect(digestBuilder.build).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(deliveries.settle).toHaveBeenCalledWith('d1', { status: 'SKIPPED', reason: 'NOT_CONNECTED' }, T0);
  });

  it('AC-14: a DIGEST row whose digest was switched off since is SKIPPED as DIGEST_OFF without building the text', async () => {
    const { dispatcher, deliveries, digestBuilder, client, connections } = setupWith([digestRow()]);
    deliveries.content.mockResolvedValue({ userDisabled: false, notification: null });
    connections.find.mockResolvedValue(linkRecord({ digestEnabled: false }));

    await dispatcher.tick(T0);

    expect(digestBuilder.build).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(deliveries.settle).toHaveBeenCalledWith('d1', { status: 'SKIPPED', reason: 'DIGEST_OFF' }, T0);
  });

  it('AC-15: when the digest cannot be built the row is tried again and nothing is sent', async () => {
    const { dispatcher, deliveries, digestBuilder, client } = setupWith([digestRow({ attempts: 1 })]);
    deliveries.content.mockResolvedValue({ userDisabled: false, notification: null });
    digestBuilder.build.mockRejectedValue(new Error('home snapshot failed'));

    await dispatcher.tick(T0);

    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(deliveries.settle).not.toHaveBeenCalled();
    expect(deliveries.retryAt).toHaveBeenCalledWith(
      'd1',
      new Date(T0.getTime() + 2 * 60_000),
      'home snapshot failed',
    );
  });

  it('US-009: a DIGEST row whose period is missing cannot be built and is tried again', async () => {
    const { dispatcher, deliveries, digestBuilder, client } = setupWith([
      digestRow({ periodStart: null, periodEnd: null, attempts: 1 }),
    ]);
    deliveries.content.mockResolvedValue({ userDisabled: false, notification: null });

    await dispatcher.tick(T0);

    expect(digestBuilder.build).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(deliveries.retryAt).toHaveBeenCalledWith('d1', new Date(T0.getTime() + 2 * 60_000), 'telegram d1 has no period to digest');
  });

  it('AC-15: onModuleInit with a token and sweepEnabled claims after 5 seconds and not again while the tick waits on sendMessage', async () => {
    vi.useFakeTimers();
    const { dispatcher, deliveries, client } = setupWith([row()], { configured: true, sweepEnabled: true });
    // The first send never answers, so the tick is still in flight when the next interval fires.
    client.sendMessage.mockImplementation(() => new Promise<void>(() => undefined));

    dispatcher.onModuleInit();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(deliveries.claimDue).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(deliveries.claimDue).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(deliveries.claimDue).toHaveBeenCalledTimes(1);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);

    dispatcher.onModuleDestroy();
  });

  it('AC-15: without a token the interval never claims a row', async () => {
    vi.useFakeTimers();
    const { dispatcher, deliveries } = setup({ configured: false, sweepEnabled: true });

    dispatcher.onModuleInit();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(deliveries.claimDue).not.toHaveBeenCalled();
    dispatcher.onModuleDestroy();
  });

  it('US-007: with sweepEnabled false the interval never claims a row', async () => {
    vi.useFakeTimers();
    const { dispatcher, deliveries } = setup({ configured: true, sweepEnabled: false });

    dispatcher.onModuleInit();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(deliveries.claimDue).not.toHaveBeenCalled();
    dispatcher.onModuleDestroy();
  });

  it('US-007: a scheduled tick that fails to claim is logged and the next interval tries again', async () => {
    vi.useFakeTimers();
    const { dispatcher, deliveries } = setup({ configured: true, sweepEnabled: true });
    deliveries.claimDue.mockRejectedValueOnce(new Error('store down'));

    dispatcher.onModuleInit();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deliveries.claimDue).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(deliveries.claimDue).toHaveBeenCalledTimes(2);
    dispatcher.onModuleDestroy();
  });

  it('AC-15: tick calls scheduleDue before it claims rows', async () => {
    const { dispatcher, deliveries, digestScheduler } = setup();
    const order: string[] = [];
    digestScheduler.scheduleDue.mockImplementation(async () => {
      order.push('scheduleDue');
    });
    deliveries.claimDue.mockImplementation(async () => {
      order.push('claimDue');
      return [];
    });

    await dispatcher.tick(T0);

    expect(digestScheduler.scheduleDue).toHaveBeenCalledWith(T0);
    expect(order).toEqual(['scheduleDue', 'claimDue']);
  });

  it('US-008: when scheduleDue rejects the tick logs and still claims the due rows', async () => {
    const { dispatcher, deliveries, digestScheduler } = setup();
    digestScheduler.scheduleDue.mockRejectedValue(new Error('store down'));

    await dispatcher.tick(T0);

    expect(deliveries.claimDue).toHaveBeenCalledWith(T0, 20, ['NOTIFICATION', 'DIGEST']);
  });
});

import { ConfigService } from '@nestjs/config';
import { NotificationWriter } from './notification-writer';
import { ticketDraft } from './ticket-notification-text';
import type { NotificationDraft } from './notification.types';
import { UserEventBus } from '../live/user-event-bus';
import { EmailAvailability } from '../email/email-availability';
import { EMAIL_CFG, emailConfig } from '../config/email.config';

const CREATED_AT = new Date('2026-10-10T12:00:00.000Z');
const plusSec = (base: Date, sec: number) => new Date(base.getTime() + sec * 1000);

const draft = (userId: string, over: Partial<NotificationDraft> = {}): NotificationDraft => ({
  userId, projectId: 'p1', category: 'WATCHED_ACTIVITY', kind: 'ticket_commented', title: 't', body: null, link: '/l',
  params: {}, sourceType: 'ticket_event', sourceId: 'e1', actorId: 'actor', ...over,
});

interface SetupOptions {
  /** Delays the stub `EmailAvailability.config()` returns (defaults match the config defaults: 300 / 60). */
  delaySec?: number;
  approvalDelaySec?: number;
  configured?: boolean;
  /** Replaces the stub with a real `EmailAvailability` (AC-3). */
  email?: EmailAvailability;
}

function setup(options: SetupOptions = {}) {
  const order: string[] = [];
  const eligibility = { filter: vi.fn(async (d: readonly NotificationDraft[]) => d.filter((x) => x.userId !== 'ineligible')) };
  const preferences = {
    disabledUserIds: vi.fn(async () => new Set(['muted-pref'])),
    emailAllowedUserIds: vi.fn(async (userIds: readonly string[]) => new Set(userIds)),
    telegramAllowedUserIds: vi.fn(async (userIds: readonly string[]) => new Set(userIds)),
  };
  const repo = {
    insertMany: vi.fn(async (d: readonly NotificationDraft[]) => {
      order.push('insert');
      return d.map((x, i) => ({ id: `n${i}`, userId: x.userId, category: x.category, kind: x.kind, createdAt: CREATED_AT }));
    }),
  };
  const bus = new UserEventBus();
  vi.spyOn(bus, 'publish').mockImplementation(() => { order.push('publish'); });
  const email = options.email ?? {
    configured: options.configured ?? true,
    config: vi.fn(() => ({ delaySec: options.delaySec ?? 300, approvalDelaySec: options.approvalDelaySec ?? 60 })),
  };
  const schedule = {
    scheduleNotifications: vi.fn(async (rows: readonly unknown[]) => { order.push('schedule'); return rows.length; }),
  };
  const recipients = { emails: vi.fn(async (ids: readonly string[]) => new Map(ids.map((id) => [id, `${id}@example.com`]))) };
  const telegram = {
    queueNotifications: vi.fn(async (_rows: readonly unknown[]) => { order.push('telegram'); }),
    claimDue: vi.fn(async () => []),
    settle: vi.fn(async () => undefined),
    retryAt: vi.fn(async () => undefined),
  };
  const txManager = {
    run: vi.fn(async (fn: () => Promise<unknown>) => { order.push('tx-start'); try { return await fn(); } finally { order.push('tx-end'); } }),
    getClient: vi.fn(),
    isInTransaction: vi.fn(() => false),
  };
  const writer = new NotificationWriter(
    eligibility as never, preferences as never, repo as never, bus,
    email as never, schedule as never, recipients as never, txManager as never,
    telegram as never,
  );
  return { writer, eligibility, preferences, repo, bus, email, schedule, recipients, telegram, txManager, order };
}

describe('NotificationWriter (S4a §2.1)', () => {
  it('filters eligibility, then preferences per category, inserts, then publishes each inserted row', async () => {
    const { writer, preferences, repo, bus } = setup();
    const count = await writer.deliver([draft('a'), draft('ineligible'), draft('muted-pref'), draft('b', { category: 'ASSIGNED', kind: 'ticket_assigned' })]);
    expect(count).toBe(2);
    expect(preferences.disabledUserIds).toHaveBeenCalledWith(['a', 'muted-pref'], 'WATCHED_ACTIVITY', 'in_app');
    expect(preferences.disabledUserIds).toHaveBeenCalledWith(['b'], 'ASSIGNED', 'in_app');
    expect(repo.insertMany.mock.calls[0][0].map((d: NotificationDraft) => d.userId)).toEqual(['a', 'b']);
    expect(bus.publish).toHaveBeenCalledWith({ type: 'notification', userId: 'a', id: 'n0', at: expect.any(String) });
  });

  it('publishes nothing when the insert added no rows (redelivery)', async () => {
    const { writer, repo, bus } = setup();
    repo.insertMany.mockResolvedValueOnce([]);
    await expect(writer.deliver([draft('a')])).resolves.toBe(0);
    expect(bus.publish).not.toHaveBeenCalled();
  });

  it('does nothing for no drafts', async () => {
    const { writer, eligibility } = setup();
    await expect(writer.deliver([])).resolves.toBe(0);
    expect(eligibility.filter).not.toHaveBeenCalled();
  });

  it('propagates a database failure so the outbox retries', async () => {
    const { writer, repo } = setup();
    repo.insertMany.mockRejectedValueOnce(new Error('db down'));
    await expect(writer.deliver([draft('a')])).rejects.toThrow('db down');
  });

  it('truncates: a draft built from a huge title and comment inserts without error (Review Focus 4)', async () => {
    const { writer, repo } = setup();
    const huge = ticketDraft({
      kind: 'ticket_commented', userId: 'a', eventId: 'e9', actorId: 'actor', projectId: 'p1', slug: 's', ref: 'S-1',
      ticketTitle: 'x'.repeat(5000), actorName: 'y'.repeat(300), excerpt: 'z'.repeat(100_000),
    });
    await expect(writer.deliver([huge])).resolves.toBe(1);
    const inserted = repo.insertMany.mock.calls[0][0][0] as NotificationDraft;
    expect(inserted.title.length).toBeLessThanOrEqual(200);
    expect((inserted.body ?? '').length).toBeLessThanOrEqual(280);
  });
});

describe('NotificationWriter email scheduling (S4b US-002)', () => {
  it('US-002 AC16: schedules the inserted id and the user address at createdAt + EMAIL_DELAY_SEC', async () => {
    const { writer, schedule, recipients } = setup();
    await writer.deliver([draft('a', { category: 'ASSIGNED', kind: 'ticket_assigned' })]);
    expect(recipients.emails).toHaveBeenCalledWith(['a']);
    expect(schedule.scheduleNotifications).toHaveBeenCalledTimes(1);
    expect(schedule.scheduleNotifications.mock.calls[0][0]).toEqual([
      expect.objectContaining({ notificationId: 'n0', userId: 'a', toEmail: 'a@example.com', dueAt: plusSec(CREATED_AT, 300) }),
    ]);
  });

  it('US-002 AC17: an approval_requested notification uses EMAIL_APPROVAL_DELAY_SEC', async () => {
    const { writer, schedule } = setup();
    await writer.deliver([draft('a', { category: 'FLEET_NEEDS_YOU', kind: 'approval_requested' })]);
    expect(schedule.scheduleNotifications).toHaveBeenCalled();
    const [row] = schedule.scheduleNotifications.mock.calls[0][0] as Array<{ dueAt: Date }>;
    expect(row.dueAt).toEqual(plusSec(CREATED_AT, 60));
  });

  it('US-002 AC18: unconfigured email still inserts notifications (inside the transaction) and never schedules', async () => {
    const { writer, repo, schedule, txManager } = setup({ configured: false });
    await writer.deliver([draft('a', { category: 'ASSIGNED' })]);
    expect(repo.insertMany).toHaveBeenCalledTimes(1);
    expect(txManager.run).toHaveBeenCalled();
    expect(schedule.scheduleNotifications).not.toHaveBeenCalled();
  });

  it('US-002 AC19: a user excluded by emailAllowedUserIds is left out of the scheduled rows', async () => {
    const { writer, preferences, schedule } = setup();
    preferences.emailAllowedUserIds.mockResolvedValue(new Set(['v']));
    await writer.deliver([draft('u', { category: 'ASSIGNED' }), draft('v', { category: 'ASSIGNED', sourceId: 'e2' })]);
    expect(schedule.scheduleNotifications).toHaveBeenCalled();
    const scheduled = schedule.scheduleNotifications.mock.calls[0][0] as Array<{ userId: string }>;
    expect(scheduled.some((r: { userId: string }) => r.userId === 'u')).toBe(false);
    expect(scheduled.filter((r: { userId: string }) => r.userId === 'v')).toHaveLength(1);
  });

  it('US-002 AC20: a schedule failure rolls back the inserted rows and the retry redoes insert + schedule', async () => {
    const { writer, repo, schedule, txManager } = setup();
    const committed: unknown[] = [];
    txManager.run.mockImplementation(async (fn: () => Promise<unknown>) => {
      const before = committed.length;
      try { return await fn(); } catch (error) { committed.splice(before); throw error; }
    });
    repo.insertMany.mockImplementation(async (d: readonly NotificationDraft[]) => {
      const rows = d.map((x, i) => ({ id: `n${i}`, userId: x.userId, category: x.category, kind: x.kind, createdAt: CREATED_AT }));
      committed.push(...rows);
      return rows;
    });
    schedule.scheduleNotifications
      .mockRejectedValueOnce(new Error('schedule unavailable'))
      .mockResolvedValueOnce(1);
    await expect(writer.deliver([draft('a', { category: 'ASSIGNED' })])).rejects.toThrow('schedule unavailable');
    expect(committed).toHaveLength(0);
    await writer.deliver([draft('a', { category: 'ASSIGNED' })]);
    expect(repo.insertMany).toHaveBeenCalledTimes(2);
    expect(schedule.scheduleNotifications).toHaveBeenCalledTimes(2);
    expect(committed).toHaveLength(1);
  });

  it('US-002: insert and schedule both run inside the transaction, publishes only after it commits', async () => {
    const { writer, order } = setup();
    await writer.deliver([draft('a', { category: 'ASSIGNED' })]);
    const txStart = order.indexOf('tx-start');
    const txEnd = order.indexOf('tx-end');
    expect(txStart).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('insert')).toBeGreaterThan(txStart);
    expect(order.indexOf('schedule')).toBeGreaterThan(order.indexOf('insert'));
    expect(order.indexOf('schedule')).toBeLessThan(txEnd);
    expect(order.indexOf('publish')).toBeGreaterThan(txEnd);
  });
});

describe('NotificationWriter email delays come from config (US-003)', () => {
  it('AC-1: a non-approval notification is due delaySec from config after createdAt', async () => {
    const { writer, schedule } = setup({ delaySec: 30 });
    await writer.deliver([draft('a', { category: 'ASSIGNED', kind: 'ticket_assigned' })]);
    const [row] = schedule.scheduleNotifications.mock.calls[0][0] as Array<{ dueAt: Date }>;
    expect(row.dueAt).toEqual(plusSec(CREATED_AT, 30));
  });

  it('AC-2: an approval_requested notification is due approvalDelaySec from config after createdAt', async () => {
    const { writer, schedule } = setup({ approvalDelaySec: 5 });
    await writer.deliver([draft('a', { category: 'FLEET_NEEDS_YOU', kind: 'approval_requested' })]);
    const [row] = schedule.scheduleNotifications.mock.calls[0][0] as Array<{ dueAt: Date }>;
    expect(row.dueAt).toEqual(plusSec(CREATED_AT, 5));
  });

  describe('AC-3: EMAIL_DELAY_SEC reaches the writer through a real EmailAvailability', () => {
    beforeEach(() => {
      vi.stubEnv('SMTP_URL', 'smtp://h:25');
      vi.stubEnv('EMAIL_FROM', 'koda@example.com');
      vi.stubEnv('WEB_PUBLIC_URL', 'https://koda.example.com');
      vi.stubEnv('EMAIL_DELAY_SEC', '45');
    });
    afterEach(() => { vi.unstubAllEnvs(); });

    it('schedules a non-approval email at createdAt plus 45 seconds', async () => {
      const config = new ConfigService({ [EMAIL_CFG]: emailConfig() });
      const { writer, schedule } = setup({ email: new EmailAvailability(config) });
      await writer.deliver([draft('a', { category: 'ASSIGNED', kind: 'ticket_assigned' })]);
      const [row] = schedule.scheduleNotifications.mock.calls[0][0] as Array<{ dueAt: Date }>;
      expect(row.dueAt).toEqual(plusSec(CREATED_AT, 45));
    });
  });
});

describe('NotificationWriter telegram queueing (operator-telegram US-006)', () => {
  const needsYou = (userId: string, over: Partial<NotificationDraft> = {}): NotificationDraft =>
    draft(userId, { category: 'FLEET_NEEDS_YOU', kind: 'approval_requested', sourceType: 'fleet_approval', ...over });

  it('AC-3: deliver for a user who is not connected does not queue a message', async () => {
    const { writer, preferences, telegram } = setup();
    preferences.telegramAllowedUserIds.mockResolvedValue(new Set());

    await writer.deliver([needsYou('a')]);

    expect(preferences.telegramAllowedUserIds).toHaveBeenCalledWith(['a'], 'FLEET_NEEDS_YOU');
    expect(telegram.queueNotifications).not.toHaveBeenCalled();
  });

  it('AC-4: deliver calls queueNotifications before the transaction ends', async () => {
    const { writer, order } = setup();

    await writer.deliver([needsYou('a')]);

    const txStart = order.indexOf('tx-start');
    const txEnd = order.indexOf('tx-end');
    expect(order.indexOf('telegram')).toBeGreaterThan(txStart);
    expect(order.indexOf('telegram')).toBeLessThan(txEnd);
  });

  it('US-006: queues the telegram message after the e-mail rows, in the same transaction', async () => {
    const { writer, order } = setup();

    await writer.deliver([needsYou('a')]);

    expect(order.indexOf('schedule')).toBeGreaterThan(-1);
    expect(order.indexOf('telegram')).toBeGreaterThan(order.indexOf('schedule'));
    expect(order.indexOf('telegram')).toBeLessThan(order.indexOf('tx-end'));
  });

  it('AC-5: deliver rejects when queueNotifications rejects, and publishes no live event', async () => {
    const { writer, telegram, bus } = setup();
    telegram.queueNotifications.mockRejectedValueOnce(new Error('delivery store down'));

    await expect(writer.deliver([needsYou('a')])).rejects.toThrow('delivery store down');

    expect(bus.publish).not.toHaveBeenCalled();
  });

  it('AC-6: deliver of a draft that inserts no row does not queue a message', async () => {
    const { writer, repo, telegram } = setup();
    // A repeat of a delivery already in the store: `insertMany` answers no rows.
    repo.insertMany.mockResolvedValueOnce([]);

    await expect(writer.deliver([needsYou('a')])).resolves.toBe(0);

    expect(telegram.queueNotifications).not.toHaveBeenCalled();
    // Control: the same writer does queue once the insert adds a row.
    await writer.deliver([needsYou('a')]);
    expect(telegram.queueNotifications).toHaveBeenCalledTimes(1);
  });

  it('US-006: queues a message with dueAt the notification createdAt, for the users telegramAllowedUserIds answers', async () => {
    const { writer, preferences, telegram } = setup();
    preferences.telegramAllowedUserIds.mockResolvedValue(new Set(['a']));

    await writer.deliver([
      needsYou('a', { sourceId: 'e1' }),
      needsYou('b', { sourceId: 'e2' }),
    ]);

    expect(telegram.queueNotifications).toHaveBeenCalledTimes(1);
    expect(telegram.queueNotifications.mock.calls[0][0]).toEqual([
      { notificationId: 'n0', userId: 'a', dueAt: CREATED_AT },
    ]);
  });

  it('US-006: asks the preference per category of the inserted rows', async () => {
    const { writer, preferences } = setup();

    await writer.deliver([
      needsYou('a', { sourceId: 'e1' }),
      draft('b', { category: 'ASSIGNED', kind: 'ticket_assigned', sourceId: 'e2' }),
    ]);

    expect(preferences.telegramAllowedUserIds).toHaveBeenCalledWith(['a'], 'FLEET_NEEDS_YOU');
    expect(preferences.telegramAllowedUserIds).toHaveBeenCalledWith(['b'], 'ASSIGNED');
  });

  it('AC-8: deliver queues a message for a connected user while e-mail is not configured', async () => {
    const { writer, schedule, telegram } = setup({ configured: false });

    await writer.deliver([needsYou('a')]);

    expect(schedule.scheduleNotifications).not.toHaveBeenCalled();
    expect(telegram.queueNotifications).toHaveBeenCalledTimes(1);
    expect(telegram.queueNotifications.mock.calls[0][0]).toEqual([
      { notificationId: 'n0', userId: 'a', dueAt: CREATED_AT },
    ]);
  });
});

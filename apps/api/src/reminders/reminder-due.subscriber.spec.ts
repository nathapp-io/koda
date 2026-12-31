import { Logger } from '@nestjs/common';
import type { FanOutPublisher } from '../outbox/fan-out-publisher';
import type { NotificationWriter } from '../notifications/notification-writer';
import { TITLE_MAX } from '../notifications/notification.types';
import { reminderSourceId, type IReminderRepository, type ReminderRecord } from './domain/reminder.domain';
import { REMINDER_DUE, type ReminderDuePayload } from './reminder-due.event';
import { ReminderDueSubscriber } from './reminder-due.subscriber';

const DUE = new Date('2027-03-01T09:00:00Z');
const LATER = new Date('2027-04-01T09:00:00Z');

const payload = (over: Partial<ReminderDuePayload> = {}): ReminderDuePayload =>
  ({ reminderId: 'r1', dueAt: DUE.toISOString(), ...over });

const reminder = (over: Partial<ReminderRecord> = {}): ReminderRecord => ({
  id: 'r1',
  userId: 'u1',
  projectId: 'p1',
  text: 'ring the dentist',
  date: '2027-03-01',
  time: '09:00',
  timezone: 'UTC',
  repeat: 'none',
  nextAt: null,
  dueAt: DUE,
  doneAt: null,
  createdAt: new Date('2027-02-01T00:00:00Z'),
  updatedAt: new Date('2027-02-01T00:00:00Z'),
  ...over,
});

/** The reminder is there and unchanged: each test overrides what it is about. */
function harness(over: {
  row?: ReminderRecord | null;
  afterDelivery?: { dueAt: Date | null } | null;
} = {}) {
  const registry = { register: vi.fn() };
  const writer = {
    deliver: vi.fn<NotificationWriter['deliver']>(async () => 1),
    resolve: vi.fn<NotificationWriter['resolve']>(async () => 1),
  };
  const repo = {
    findById: vi.fn<IReminderRepository['findById']>(async () => (over.row === undefined ? reminder() : over.row)),
    shareLockedDueAt: vi.fn<IReminderRepository['shareLockedDueAt']>(
      async () => (over.afterDelivery === undefined ? { dueAt: DUE } : over.afterDelivery),
    ),
  };
  const txManager = {
    run: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    getClient: () => undefined,
    isInTransaction: () => false,
  };
  const subscriber = new ReminderDueSubscriber(
    registry as unknown as FanOutPublisher,
    writer as unknown as NotificationWriter,
    repo as unknown as IReminderRepository,
    txManager as never,
  );
  return { subscriber, registry, writer, repo, txManager };
}

describe('ReminderDueSubscriber', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers its handler for the reminder_due event', () => {
    const h = harness();

    h.subscriber.onModuleInit();

    expect(h.registry.register).toHaveBeenCalledWith(REMINDER_DUE, h.subscriber.handle);
  });

  it('turns the event into one notification for the owner', async () => {
    const h = harness();

    await h.subscriber.handle(payload());

    expect(h.writer.deliver).toHaveBeenCalledTimes(1);
    expect(h.writer.deliver).toHaveBeenCalledWith([{
      userId: 'u1',
      projectId: null,
      category: 'REMINDERS',
      kind: 'reminder_due',
      title: 'ring the dentist',
      body: null,
      link: '/reminders',
      params: {},
      sourceType: 'reminder',
      sourceId: reminderSourceId('r1', DUE),
      actorId: null,
    }]);
    // The reminder's own project is not carried: the message is the owner's, so no project scope.
    expect(h.writer.deliver.mock.calls[0][0][0].projectId).toBeNull();
  });

  it('AC-8: sends nothing when the reminder is gone', async () => {
    const h = harness({ row: null });

    await h.subscriber.handle(payload());

    expect(h.writer.deliver).not.toHaveBeenCalled();
    expect(h.writer.resolve).not.toHaveBeenCalled();
    expect(h.repo.shareLockedDueAt).not.toHaveBeenCalled();
  });

  it('AC-9: sends nothing when dueAt differs from that of the event', async () => {
    const moved = harness({ row: reminder({ dueAt: LATER }) });

    await moved.subscriber.handle(payload());

    expect(moved.writer.deliver).not.toHaveBeenCalled();
    expect(moved.writer.resolve).not.toHaveBeenCalled();

    // Nor when the reminder was acknowledged: its `dueAt` is gone.
    const acknowledged = harness({ row: reminder({ dueAt: null }) });

    await acknowledged.subscriber.handle(payload());

    expect(acknowledged.writer.deliver).not.toHaveBeenCalled();
    expect(acknowledged.repo.shareLockedDueAt).not.toHaveBeenCalled();
  });

  it('AC-10: resolves the notification when dueAt changed while it was delivering', async () => {
    const h = harness({ afterDelivery: { dueAt: LATER } });

    await h.subscriber.handle(payload());

    expect(h.writer.deliver).toHaveBeenCalledTimes(1);
    expect(h.writer.resolve).toHaveBeenCalledWith('reminder', [reminderSourceId('r1', DUE)], expect.any(Date));
  });

  it('AC-10: resolves the notification when the reminder was deleted while it was delivering', async () => {
    const h = harness({ afterDelivery: null });

    await h.subscriber.handle(payload());

    expect(h.writer.deliver).toHaveBeenCalledTimes(1);
    expect(h.writer.resolve).toHaveBeenCalledWith('reminder', [reminderSourceId('r1', DUE)], expect.any(Date));
  });

  it('leaves the notification alone when the reminder still carries the same dueAt', async () => {
    const h = harness({ afterDelivery: { dueAt: new Date(DUE.getTime()) } });

    await h.subscriber.handle(payload());

    expect(h.repo.shareLockedDueAt).toHaveBeenCalledWith('r1');
    expect(h.writer.resolve).not.toHaveBeenCalled();
  });

  it('AC-14: a text of 500 characters gives a title of at most TITLE_MAX characters', async () => {
    const h = harness({ row: reminder({ text: 'a'.repeat(500) }) });

    await h.subscriber.handle(payload());

    const draft = h.writer.deliver.mock.calls[0][0][0];
    expect(draft.title.length).toBeLessThanOrEqual(TITLE_MAX);
    expect(draft.title).toBe(`${'a'.repeat(TITLE_MAX - 1)}…`);
  });

  it.each([
    ['a non-object', 'nonsense'],
    ['no reminder id', { dueAt: DUE.toISOString() }],
    ['no dueAt', { reminderId: 'r1' }],
    ['an unreadable dueAt', { reminderId: 'r1', dueAt: 'not-a-date' }],
  ])('skips a payload with %s and sends nothing', async (_case, raw) => {
    const h = harness();

    await h.subscriber.handle(raw);

    expect(h.repo.findById).not.toHaveBeenCalled();
    expect(h.writer.deliver).not.toHaveBeenCalled();
    expect(warn.mock.calls.map(([message]) => String(message)).join('\n')).toContain(REMINDER_DUE);
  });
});

/**
 * `reflect-metadata` is loaded first: `@SystemWriter` writes the run's key through
 * `Reflect.defineMetadata` and `runAsSystemWriter` reads it back.
 */
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { currentContext } from '../action-context/action-context';
import type { AuditRecordInput } from '../audit/audit-recorder.service';
import type { NotificationWriter } from '../notifications/notification-writer';
import type { OutboxService } from '@nathapp/nestjs-outbox';
import { reminderSourceId, type IReminderRepository, type ReminderRecord } from './domain/reminder.domain';
import { REMINDER_DUE } from './reminder-due.event';
import { ReminderTicker } from './reminder.ticker';

/** The `now` the runs are driven with: 2027-03-01 12:00 UTC. */
const NOW = new Date('2027-03-01T12:00:00Z');
const NEXT_AT = new Date('2027-03-01T11:00:00Z');

const reminder = (over: Partial<ReminderRecord> = {}): ReminderRecord => ({
  id: 'r1',
  userId: 'u1',
  projectId: null,
  text: 'buy milk',
  date: '2027-03-01',
  time: '11:00',
  timezone: 'UTC',
  repeat: 'none',
  nextAt: NEXT_AT,
  dueAt: null,
  doneAt: null,
  createdAt: new Date('2027-02-01T00:00:00Z'),
  updatedAt: new Date('2027-02-01T00:00:00Z'),
  ...over,
});

/** No read fails and nothing is due: each test overrides what it is about. */
function harness(over: { rows?: ReminderRecord[]; sweepEnabled?: boolean } = {}) {
  const repo = {
    dueBefore: vi.fn<IReminderRepository['dueBefore']>(async () => over.rows ?? []),
    markDue: vi.fn<IReminderRepository['markDue']>(async () => true),
  };
  const notifications = { resolve: vi.fn<NotificationWriter['resolve']>(async () => 0) };
  const outbox = { record: vi.fn(async (_event: { type: string; payload: unknown }) => ({ id: 'outbox-1' })) };
  const audit = { record: vi.fn<(entry: AuditRecordInput) => Promise<void>>(async () => undefined) };
  const txManager = {
    run: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    getClient: () => undefined,
    isInTransaction: () => false,
  };
  const ticker = new ReminderTicker(
    repo as unknown as IReminderRepository,
    txManager as never,
    { sweepEnabled: over.sweepEnabled ?? false },
    notifications as unknown as NotificationWriter,
    outbox as unknown as OutboxService,
    audit as never,
  );
  return { ticker, repo, notifications, outbox, audit };
}

describe('ReminderTicker', () => {
  let logError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('runs as the reminder system component the catalog key names', async () => {
    const h = harness({ rows: [reminder()] });
    let seen: ReturnType<typeof currentContext>;
    h.repo.markDue.mockImplementation(async () => {
      seen = currentContext();
      return true;
    });

    await h.ticker.run(NOW);

    expect(seen).toMatchObject({ actor: { type: 'SYSTEM', id: 'reminder' }, origin: 'system' });
  });

  it('makes a due reminder due and records the event and the audit entry', async () => {
    const h = harness({ rows: [reminder()] });

    await expect(h.ticker.run(NOW)).resolves.toBe(1);

    expect(h.repo.dueBefore).toHaveBeenCalledWith(NOW, 100);
    expect(h.repo.markDue).toHaveBeenCalledWith('r1', NEXT_AT, NEXT_AT, null);
    expect(h.outbox.record).toHaveBeenCalledWith(expect.objectContaining({
      type: REMINDER_DUE,
      payload: { reminderId: 'r1', dueAt: NEXT_AT.toISOString() },
    }));
    expect(h.audit.record).toHaveBeenCalledWith({
      key: 'system.reminder.due', resourceType: 'reminder', resourceId: 'r1', projectId: null, summary: 'due',
    });
  });

  it('sets nextAt to the next occurrence after now for a repeated reminder', async () => {
    const h = harness({ rows: [reminder({ repeat: 'monthly' })] });

    await expect(h.ticker.run(NOW)).resolves.toBe(1);

    // The occurrence of the 1st at 11:00: the run's day (2027-03-01) is passed, so it is the 1st of April.
    expect(h.repo.markDue).toHaveBeenCalledWith(
      'r1', NEXT_AT, NEXT_AT, new Date('2027-04-01T11:00:00Z'),
    );
  });

  it('skips the reminder when its nextAt is no longer the value that was read', async () => {
    const h = harness({ rows: [reminder()] });
    h.repo.markDue.mockResolvedValue(false);

    await expect(h.ticker.run(NOW)).resolves.toBe(0);

    expect(h.outbox.record).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.notifications.resolve).not.toHaveBeenCalled();
  });

  it('resolves the notification of the earlier date when the reminder was due already', async () => {
    const earlier = new Date('2027-02-01T11:00:00Z');
    const h = harness({ rows: [reminder({ repeat: 'monthly', dueAt: earlier })] });

    await expect(h.ticker.run(NOW)).resolves.toBe(1);

    expect(h.notifications.resolve).toHaveBeenCalledWith('reminder', [reminderSourceId('r1', earlier)], NOW);
  });

  it('resolves nothing when the reminder was not due before this run', async () => {
    const h = harness({ rows: [reminder()] });

    await h.ticker.run(NOW);

    expect(h.notifications.resolve).not.toHaveBeenCalled();
  });

  it('AC-6: a reminder whose transaction rejects does not stop the next one', async () => {
    const h = harness({ rows: [reminder({ id: 'a' }), reminder({ id: 'b' })] });
    h.repo.markDue.mockImplementation(async (id: string) => {
      if (id === 'a') throw new Error('the database refused the write');
      return true;
    });

    await expect(h.ticker.run(NOW)).resolves.toBe(1);

    expect(h.repo.markDue.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
    expect(h.outbox.record).toHaveBeenCalledTimes(1);
    expect(h.outbox.record).toHaveBeenCalledWith(expect.objectContaining({
      payload: { reminderId: 'b', dueAt: NEXT_AT.toISOString() },
    }));
    expect(h.audit.record.mock.calls.map(([entry]) => entry.resourceId)).toEqual(['b']);
  });

  it('AC-7: the error logged for a failed reminder holds neither its text nor the row', async () => {
    const text = 'buy milk before noon';
    const h = harness({ rows: [reminder({ id: 'a', text })] });
    h.repo.markDue.mockRejectedValue(new Error(`constraint failed for value "${text}"`));

    await expect(h.ticker.run(NOW)).resolves.toBe(0);

    const logged = logError.mock.calls.map(([message]) => String(message)).join('\n');
    expect(logged).toContain('Reminder a could not become due');
    expect(logged).toContain('constraint failed for value');
    expect(logged).not.toContain(text);
  });

  it('AC-7: a reminder text too short to mask keeps the whole error message out of the log', async () => {
    const text = 'ab';
    const h = harness({ rows: [reminder({ id: 'r1', text })] });
    h.repo.markDue.mockRejectedValue(new Error(`constraint failed for value "${text}"`));

    await expect(h.ticker.run(NOW)).resolves.toBe(0);

    const logged = logError.mock.calls.map(([message]) => String(message)).join('\n');
    expect(logged).toContain('Reminder r1 could not become due');
    expect(logged).toContain('[message withheld]');
    expect(logged).not.toContain(text);
    expect(logged).not.toContain('constraint failed');
  });

  it('AC-7: an error whose name holds the short reminder text is withheld whole', async () => {
    const text = 'ab';
    const h = harness({ rows: [reminder({ id: 'r2', text })] });
    const leaky = new Error('constraint failed');
    leaky.name = text;
    h.repo.markDue.mockRejectedValue(leaky);

    await expect(h.ticker.run(NOW)).resolves.toBe(0);

    const logged = logError.mock.calls.map(([message]) => String(message)).join('\n');
    expect(logged).toContain('Reminder r2 could not become due');
    expect(logged).toContain('[message withheld]');
    expect(logged).not.toContain(text);
  });

  it('AC-11: a poll started while an earlier poll runs answers at once and reads nothing', async () => {
    const h = harness({ rows: [] });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    h.repo.dueBefore.mockImplementation(async () => {
      reached();
      await gate;
      return [];
    });

    const first = h.ticker.poll();
    await waiting;
    await expect(h.ticker.poll()).resolves.toBeUndefined();

    expect(h.repo.dueBefore).toHaveBeenCalledTimes(1);
    release();
    await first;
    // Once the first poll settles, the next one runs again.
    await h.ticker.poll();
    expect(h.repo.dueBefore).toHaveBeenCalledTimes(2);
  });

  it('AC-12: with sweeps off no timer arms and nothing is read', async () => {
    const h = harness({ sweepEnabled: false });

    h.ticker.onModuleInit();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(600_000);

    expect(h.repo.dueBefore).not.toHaveBeenCalled();
  });

  it('with sweeps on the timer runs a poll every 60 seconds until the module is destroyed', async () => {
    const h = harness({ sweepEnabled: true });

    h.ticker.onModuleInit();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(h.repo.dueBefore).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.repo.dueBefore).toHaveBeenCalledTimes(1);

    h.ticker.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.repo.dueBefore).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a poll whose read rejects is logged and does not stop the next tick', async () => {
    const h = harness({ sweepEnabled: true });
    h.repo.dueBefore.mockRejectedValueOnce(new Error('the reminder read failed'));

    h.ticker.onModuleInit();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(logError.mock.calls.map(([message]) => String(message)).join('\n'))
      .toContain('the reminder read failed');

    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.repo.dueBefore).toHaveBeenCalledTimes(2);
    h.ticker.onModuleDestroy();
  });
});

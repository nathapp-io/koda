/**
 * US-008: a reminder that becomes due is told to its owner once, from the ticker's run and the outbox.
 * Run: cd apps/api && bun run test:scoped test/integration/reminders/reminder-due.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { FanOutPublisher } from '../../../src/outbox/fan-out-publisher';
import { ReminderTicker } from '../../../src/reminders/reminder.ticker';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';
import { createMemberWithToken } from '../../helpers/user-fixtures';
import { outboxRecord } from '../../helpers/outbox-record';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

/** The first occurrence of every reminder the spec makes: June 15 of a future year, 09:00 UTC. */
const DATE = `${new Date().getUTCFullYear() + 2}-06-15`;
const START = new Date(`${DATE}T09:00:00.000Z`);
/** The same day `months` later, at the same time. */
const addMonths = (from: Date, months: number): Date => new Date(Date.UTC(
  from.getUTCFullYear(), from.getUTCMonth() + months, from.getUTCDate(), from.getUTCHours(), from.getUTCMinutes(),
));

interface ReminderView { id: string; nextAt: string | null; dueAt: string | null; doneAt: string | null }
interface NotificationView {
  id: string; category: string; kind: string; title: string; link: string;
  resolvedAt: string | null;
}

describeIntegration('a reminder that becomes due (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let ticker: ReminderTicker;
  let publisher: FanOutPublisher;
  let serial = 0;

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const user = () => createMemberWithToken(server, db, {
    email: `reminder-due-${++serial}@reminders.test`, name: 'Reminder owner',
  });
  const create = (token: string, over: object = {}) => request(server).post('/api/me/reminders')
    .set(bearer(token))
    .send({ text: 'ring the dentist', date: DATE, time: '09:00', timezone: 'UTC', repeat: 'none', ...over });
  const inbox = async (token: string): Promise<NotificationView[]> =>
    data<{ records: NotificationView[] }>(
      await request(server).get('/api/me/notifications').set(bearer(token)).expect(200),
    ).records;
  /** Runs the outbox fan-out, as the outbox relay does in production. */
  const deliver = async (): Promise<void> => {
    const rows = await db.outboxEvent.findMany({
      where: { type: 'reminder_due' }, orderBy: { createdAt: 'asc' },
    });
    for (const row of rows) {
      await publisher.publish(outboxRecord(row.type, JSON.parse(row.payload), {
        id: row.id, metadata: { projectId: row.projectId, eventId: row.eventId },
      }));
    }
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    ticker = app.get(ReminderTicker);
    publisher = app.get(FanOutPublisher);
  });
  afterAll(async () => { await app?.close(); });
  beforeEach(async () => {
    resetThrottle(app);
    // The ticker reads every user's reminders: each test starts with its own and nobody else's.
    await db.reminder.deleteMany();
    await db.outboxEvent.deleteMany();
    await db.notification.deleteMany();
  });

  it('AC-1: a reminder that comes due tells its owner once, with the reminder as title', async () => {
    const owner = await user();
    const row = data<ReminderView>(await create(owner.token).expect(201));
    expect(row.nextAt).toBe(START.toISOString());

    expect(await ticker.run(START)).toBe(1);
    await deliver();

    const rows = await inbox(owner.token);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      category: 'REMINDERS', kind: 'reminder_due', title: 'ring the dentist', link: '/reminders',
    });
    expect(rows[0].resolvedAt).toBeNull();
    const stored = await db.reminder.findUniqueOrThrow({ where: { id: row.id } });
    expect(stored.dueAt).toEqual(START);
    expect(stored.nextAt).toBeNull();
  });

  it('AC-2: a run one second before nextAt makes nothing due', async () => {
    const owner = await user();
    await create(owner.token).expect(201);

    expect(await ticker.run(new Date(START.getTime() - 1000))).toBe(0);

    expect(await db.outboxEvent.count()).toBe(0);
    expect(await db.reminder.findFirstOrThrow({ where: { userId: owner.id } }))
      .toMatchObject({ dueAt: null, nextAt: START });
    expect(await inbox(owner.token)).toEqual([]);
  });

  it('AC-3: a monthly reminder three months late is due once and its nextAt moves past now', async () => {
    const owner = await user();
    const row = data<ReminderView>(await create(owner.token, { repeat: 'monthly' }).expect(201));
    const now = addMonths(START, 3);

    expect(await ticker.run(now)).toBe(1);

    const stored = await db.reminder.findUniqueOrThrow({ where: { id: row.id } });
    // The date it was first due, not the three it missed, and the next occurrence after `now`.
    expect(stored.dueAt).toEqual(START);
    expect(stored.nextAt).toEqual(addMonths(START, 4));
    expect(stored.nextAt?.getTime()).toBeGreaterThan(now.getTime());
    expect(await db.outboxEvent.count({ where: { type: 'reminder_due' } })).toBe(1);
  });

  it('AC-4: a second run at the same now creates no second event', async () => {
    const owner = await user();
    await create(owner.token, { repeat: 'monthly' }).expect(201);

    expect(await ticker.run(START)).toBe(1);
    expect(await ticker.run(START)).toBe(0);

    expect(await db.outboxEvent.count({ where: { type: 'reminder_due' } })).toBe(1);
  });

  it('AC-5: a repeated reminder due again before it was acknowledged resolves the earlier notification', async () => {
    const owner = await user();
    const row = data<ReminderView>(await create(owner.token, { repeat: 'monthly' }).expect(201));

    expect(await ticker.run(START)).toBe(1);
    await deliver();
    const first = (await inbox(owner.token))[0];
    expect(first).toMatchObject({ kind: 'reminder_due' });
    expect(first.resolvedAt).toBeNull();

    const second = addMonths(START, 1);
    expect(await ticker.run(second)).toBe(1);
    await deliver();

    const rows = await inbox(owner.token);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === first.id)?.resolvedAt).not.toBeNull();
    expect(rows.find((r) => r.id !== first.id)?.resolvedAt).toBeNull();
    expect((await db.reminder.findUniqueOrThrow({ where: { id: row.id } })).dueAt).toEqual(second);
  });
});

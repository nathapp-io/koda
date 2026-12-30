/**
 * US-006: Reminder rows against PostgreSQL — the page of a user's reminders, the date-guarded writes and
 * the cascade off `User`.
 * Run: cd apps/api && bun run test:scoped test/integration/reminders/reminder-repository.integration.spec.ts
 */
import { PrismaReminderRepository } from '../../../src/reminders/prisma-reminder.repository';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';
import { createTestPrismaClient } from '../../helpers/test-prisma';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface ReminderOver {
  text?: string;
  nextAt?: Date | null;
  dueAt?: Date | null;
  doneAt?: Date | null;
}

describeIntegration('PrismaReminderRepository (PG)', () => {
  const prisma = createTestPrismaClient();
  const repo = new PrismaReminderRepository({ client: prisma } as never);

  const makeUser = (email: string) => prisma.user.create({ data: { email, passwordHash: 'hash' } });

  const addReminder = (userId: string, over: ReminderOver = {}) =>
    prisma.reminder.create({
      data: {
        userId,
        text: over.text ?? 'water the plants',
        date: '2027-01-15',
        time: '09:00',
        timezone: 'UTC',
        repeat: 'none',
        nextAt: over.nextAt === undefined ? new Date('2027-01-15T09:00:00.000Z') : over.nextAt,
        dueAt: over.dueAt ?? null,
        doneAt: over.doneAt ?? null,
      },
    });

  const openPage = (userId: string, current = 1, size = 20) => repo.page(userId, 'open', { current, size });
  const donePage = (userId: string, current = 1, size = 20) => repo.page(userId, 'done', { current, size });

  let owner: string;
  let other: string;

  beforeAll(async () => {
    await resetDb();
  });
  beforeEach(async () => {
    await prisma.reminder.deleteMany();
    await prisma.user.deleteMany();
    owner = (await makeUser('reminders-owner@koda.test')).id;
    other = (await makeUser('reminders-other@koda.test')).id;
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('AC-9: the open page lists a due reminder before one with an earlier nextAt', async () => {
    const earlier = await addReminder(owner, { text: 'earlier', nextAt: new Date('2027-01-10T09:00:00.000Z') });
    const due = await addReminder(owner, {
      text: 'due',
      nextAt: new Date('2027-02-01T09:00:00.000Z'),
      dueAt: new Date('2027-01-05T09:00:00.000Z'),
    });

    const page = await openPage(owner);

    expect(page.records.map((r) => r.id)).toEqual([due.id, earlier.id]);
    expect(page.total).toBe(2);
    expect(page.hasNext).toBe(false);
  });

  it('AC-10: the open page of one user holds none of another user', async () => {
    const mine = await addReminder(owner, { text: 'mine' });
    await addReminder(other, { text: 'theirs' });

    const page = await openPage(owner);

    expect(page.records.map((r) => r.id)).toEqual([mine.id]);
    expect(page.total).toBe(1);
  });

  it('AC-11: deleting a user deletes the reminders of that user', async () => {
    await addReminder(owner, { text: 'mine' });
    await addReminder(other, { text: 'theirs' });

    await prisma.user.delete({ where: { id: owner } });

    expect(await prisma.reminder.count({ where: { userId: owner } })).toBe(0);
    expect(await prisma.reminder.count({ where: { userId: other } })).toBe(1);
  });

  it('AC-12: acknowledge with a dueAt other than the stored one answers false and changes nothing', async () => {
    const stored = new Date('2027-01-05T09:00:00.000Z');
    const row = await addReminder(owner, { dueAt: stored });

    const acknowledged = await repo.acknowledge(row.id, new Date('2027-01-06T09:00:00.000Z'), stored);

    expect(acknowledged).toBe(false);
    const after = await prisma.reminder.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.dueAt).toEqual(stored);
    expect(after.doneAt).toBeNull();
  });

  it('AC-13: markDue with a nextAt other than the stored one answers false and changes nothing', async () => {
    const stored = new Date('2027-01-15T09:00:00.000Z');
    const row = await addReminder(owner, { nextAt: stored });

    const marked = await repo.markDue(row.id, new Date('2027-01-16T09:00:00.000Z'), stored, null);

    expect(marked).toBe(false);
    const after = await prisma.reminder.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.nextAt).toEqual(stored);
    expect(after.dueAt).toBeNull();
  });

  it('acknowledge with the stored dueAt clears dueAt and keeps a repeating reminder open', async () => {
    const stored = new Date('2027-01-05T09:00:00.000Z');
    const row = await addReminder(owner, { dueAt: stored, nextAt: new Date('2027-02-15T09:00:00.000Z') });

    const acknowledged = await repo.acknowledge(row.id, stored, null);

    expect(acknowledged).toBe(true);
    const after = await prisma.reminder.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.dueAt).toBeNull();
    expect(after.doneAt).toBeNull();
    expect(after.nextAt).toEqual(new Date('2027-02-15T09:00:00.000Z'));
  });

  it('acknowledge with doneAt closes a reminder that has no occurrence left', async () => {
    const stored = new Date('2027-01-05T09:00:00.000Z');
    const doneAt = new Date('2027-01-05T10:00:00.000Z');
    const row = await addReminder(owner, { dueAt: stored, nextAt: null });

    expect(await repo.acknowledge(row.id, stored, doneAt)).toBe(true);

    const after = await prisma.reminder.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.dueAt).toBeNull();
    expect(after.doneAt).toEqual(doneAt);
  });

  it('markDue with the stored nextAt sets dueAt and moves nextAt on', async () => {
    const stored = new Date('2027-01-15T09:00:00.000Z');
    const next = new Date('2027-02-15T09:00:00.000Z');
    const row = await addReminder(owner, { nextAt: stored });

    expect(await repo.markDue(row.id, stored, stored, next)).toBe(true);

    const after = await prisma.reminder.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.dueAt).toEqual(stored);
    expect(after.nextAt).toEqual(next);
  });

  it('the done page lists the newest doneAt first and holds no open reminder', async () => {
    const older = await addReminder(owner, { doneAt: new Date('2027-01-02T09:00:00.000Z'), nextAt: null });
    const newer = await addReminder(owner, { doneAt: new Date('2027-01-03T09:00:00.000Z'), nextAt: null });
    await addReminder(owner, { text: 'still open' });

    const page = await donePage(owner);

    expect(page.records.map((r) => r.id)).toEqual([newer.id, older.id]);
    expect(page.total).toBe(2);
  });

  it('a second open page carries on with the open reminders that are not due', async () => {
    const dueFirst = await addReminder(owner, {
      text: 'due first',
      nextAt: new Date('2027-02-01T09:00:00.000Z'),
      dueAt: new Date('2027-01-05T09:00:00.000Z'),
    });
    const dueSecond = await addReminder(owner, {
      text: 'due second',
      nextAt: new Date('2027-02-02T09:00:00.000Z'),
      dueAt: new Date('2027-01-06T09:00:00.000Z'),
    });
    const restingFirst = await addReminder(owner, { text: 'resting first', nextAt: new Date('2027-01-10T09:00:00.000Z') });
    const restingSecond = await addReminder(owner, { text: 'resting second', nextAt: new Date('2027-01-11T09:00:00.000Z') });
    await addReminder(owner, { text: 'resting third', nextAt: new Date('2027-01-12T09:00:00.000Z') });

    const first = await openPage(owner, 1, 2);
    const second = await openPage(owner, 2, 2);

    expect(first.records.map((r) => r.id)).toEqual([dueFirst.id, dueSecond.id]);
    expect(first.total).toBe(5);
    expect(first.hasNext).toBe(true);
    expect(second.records.map((r) => r.id)).toEqual([restingFirst.id, restingSecond.id]);
    expect(second.hasPrev).toBe(true);
  });

  it('countOpen counts the user\u2019s open reminders and ignores the done ones and other users\u2019', async () => {
    await addReminder(owner, { text: 'first' });
    await addReminder(owner, { text: 'second', dueAt: new Date('2027-01-05T09:00:00.000Z') });
    await addReminder(owner, { text: 'done', doneAt: new Date('2027-01-05T09:00:00.000Z'), nextAt: null });
    await addReminder(other, { text: 'theirs' });

    expect(await repo.countOpen(owner)).toBe(2);
  });
});

import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { reminderSourceId } from '../../../src/reminders/domain/reminder.domain';
import { PrismaReminderRepository } from '../../../src/reminders/prisma-reminder.repository';
import { revokeProjectRoles, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { MembershipService } from '../../../src/permissions/membership.service';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb, expectGuardActive, withTestActor } from '../../helpers/action-context';
import { createMemberWithToken } from '../../helpers/user-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

const describeDb = canRunDbTests() ? describe : describe.skip;
const FUTURE = `${new Date().getUTCFullYear() + 2}-06-15`;
const LATER = `${new Date().getUTCFullYear() + 3}-06-15`;
const DUE = new Date('2020-06-15T09:00:00Z');
const input = { text: '  private reminder text  ', date: FUTURE, timezone: 'UTC' };
interface View {
  id: string; text: string; date: string; time: string; timezone: string; repeat: string;
  project: { id: string; slug: string } | null;
  nextAt: string | null; dueAt: string | null; doneAt: string | null;
}

describeDb('my reminders API (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let rootToken: string;
  let agentKey: string;
  let serial = 0;
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const user = () => createMemberWithToken(server, db, {
    email: `reminder-${++serial}@reminders.test`, name: 'Reminder owner',
  });
  const post = (token: string, body: object = input) =>
    request(server).post('/api/me/reminders').set(bearer(token)).send(body);
  const patch = (token: string, id: string, body: object) =>
    request(server).patch(`/api/me/reminders/${id}`).set(bearer(token)).send(body);
  const ack = (token: string, id: string) =>
    request(server).post(`/api/me/reminders/${id}/acknowledge`).set(bearer(token)).send({});
  const remove = (token: string, id: string) =>
    request(server).delete(`/api/me/reminders/${id}`).set(bearer(token));
  const seed = (userId: string, overrides: object = {}) => db.reminder.create({
    data: { userId, ...input, time: '09:00', repeat: 'none', nextAt: null, dueAt: DUE, ...overrides },
  });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    rootToken = data<{ accessToken: string }>(await request(server).post('/api/auth/register')
      .send({ email: 'root@reminders.test', name: 'Root', password: TEST_PASSWORD }).expect(201)).accessToken;
    agentKey = data<{ apiKey: string }>(await request(server).post('/api/agents').set(bearer(rootToken))
      .send({ name: 'Reminder Agent', slug: 'reminder-agent' }).expect(201)).apiKey;
  });
  afterAll(async () => { await app?.close(); });
  beforeEach(() => resetThrottle(app));

  it('writes require action context', async () => { await expectGuardActive(app); });

  it('AC-1: creates with default time and repeat and a future nextAt', async () => {
    const owner = await user();
    const row = data<View>(await post(owner.token).expect(201));
    expect(row).toEqual({ id: expect.any(String), text: input.text.trim(), date: FUTURE,
      time: '09:00', timezone: 'UTC', repeat: 'none', project: null,
      nextAt: `${FUTURE}T09:00:00.000Z`, dueAt: null, doneAt: null });
    expect(await db.reminder.findUnique({ where: { id: row.id } })).toMatchObject({ userId: owner.id });
  });
  it('AC-2: refuses a past one-off date', async () => {
    const owner = await user();
    await post(owner.token, { ...input, date: '2000-01-01', repeat: 'none' }).expect(400);
    expect(await db.reminder.count({ where: { userId: owner.id } })).toBe(0);
  });
  it('AC-3: refuses patch to past one-off date without changing anything', async () => {
    const owner = await user();
    const row = await seed(owner.id, { dueAt: null, nextAt: new Date(`${FUTURE}T09:00:00Z`) });
    await patch(owner.token, row.id, { date: '2000-01-01' }).expect(400);
    expect(await db.reminder.findUnique({ where: { id: row.id } })).toEqual(row);
  });
  it.each([{ timezone: 'Mars/Base' }, { date: '2027-02-30' }, { time: '25:00' }])(
    'AC-4: refuses invalid schedule %j', async (invalid) => {
      const owner = await user();
      await post(owner.token, { ...input, ...invalid }).expect(400);
      expect(await db.reminder.count({ where: { userId: owner.id } })).toBe(0);
    },
  );
  it('AC-5: refuses a project the user cannot read', async () => {
    const owner = await user();
    const project = data<{ id: string }>(await request(server).post('/api/projects').set(bearer(rootToken))
      .send({ name: 'Private', slug: 'reminder-private', key: 'RPR' }).expect(201));
    await post(owner.token, { ...input, projectId: project.id }).expect(403);
    expect(await db.reminder.count({ where: { userId: owner.id } })).toBe(0);
  });
  it('AC-6: refuses a 201st open reminder', async () => {
    const owner = await user();
    await db.reminder.createMany({ data: Array.from({ length: 200 }, () => ({
      userId: owner.id, ...input, time: '09:00', repeat: 'none',
    })) });
    await post(owner.token).expect(409);
    expect(await db.reminder.count({ where: { userId: owner.id } })).toBe(200);
  });
  it('AC-7: schedule change reopens a done reminder', async () => {
    const owner = await user();
    const row = await seed(owner.id, { dueAt: null, doneAt: DUE });
    const updated = data<View>(await patch(owner.token, row.id, { date: LATER }).expect(200));
    expect(updated).toMatchObject({ doneAt: null, dueAt: null, nextAt: `${LATER}T09:00:00.000Z` });
  });
  it('AC-8: text change with unchanged schedule keeps nextAt and dueAt', async () => {
    const owner = await user();
    const nextAt = new Date(`${FUTURE}T09:00:00Z`);
    const row = await seed(owner.id, { repeat: 'monthly', nextAt });
    const updated = data<View>(await patch(owner.token, row.id, {
      text: 'new text', date: row.date, time: row.time, timezone: row.timezone, repeat: row.repeat,
    }).expect(200));
    expect(updated).toMatchObject({ text: 'new text', dueAt: DUE.toISOString(), nextAt: nextAt.toISOString() });
    const audits = await db.auditEntry.findMany({ where: { resourceId: row.id } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ summary: 'fields: text' });
  });
  it('AC-9: acknowledging a due one-off closes it', async () => {
    const owner = await user();
    const row = await seed(owner.id);
    const updated = data<View>(await ack(owner.token, row.id).expect(200));
    expect(updated).toMatchObject({ dueAt: null, nextAt: null, doneAt: expect.any(String) });
    if (updated.doneAt === null) throw new Error('one-off reminder was not closed');
    expect(new Date(updated.doneAt).getTime()).toBeGreaterThan(DUE.getTime());
  });
  it('AC-10: acknowledging a due monthly reminder leaves it open', async () => {
    const owner = await user();
    const nextAt = new Date(`${FUTURE}T09:00:00Z`);
    const row = await seed(owner.id, { repeat: 'monthly', nextAt });
    expect(data<View>(await ack(owner.token, row.id).expect(200)))
      .toMatchObject({ dueAt: null, doneAt: null, nextAt: nextAt.toISOString() });
  });
  it('AC-11: refuses acknowledging a reminder that is not due', async () => {
    const owner = await user();
    const row = await seed(owner.id, { dueAt: null });
    await ack(owner.token, row.id).expect(409);
    expect(await db.reminder.findUnique({ where: { id: row.id } })).toEqual(row);
  });
  it('AC-12: patch, delete and acknowledge hide another user\'s reminder', async () => {
    const owner = await user();
    const other = await user();
    const original = await seed(owner.id);
    // Prove the route exists and can write this row before checking that ownership hides it.
    await patch(owner.token, original.id, { text: 'owner edit' }).expect(200);
    const row = await db.reminder.findUniqueOrThrow({ where: { id: original.id } });
    await patch(other.token, row.id, { text: 'stolen' }).expect(404);
    await remove(other.token, row.id).expect(404);
    await ack(other.token, row.id).expect(404);
    expect(await db.reminder.findUnique({ where: { id: row.id } })).toEqual(row);
  });
  it('AC-13: all five routes refuse agents', async () => {
    await request(server).get('/api/me/reminders').set(bearer(agentKey)).expect(403);
    await post(agentKey).expect(403);
    await patch(agentKey, 'missing', { text: 'x' }).expect(403);
    await ack(agentKey, 'missing').expect(403);
    await remove(agentKey, 'missing').expect(403);
  });
  it('AC-14: creation audits key and created summary without reminder text', async () => {
    const owner = await user();
    const row = data<View>(await post(owner.token).expect(201));
    const audits = await db.auditEntry.findMany({ where: { resourceType: 'reminder', resourceId: row.id } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ key: 'reminder.manage', actorId: owner.id, summary: 'created' });
    expect(JSON.stringify(audits)).not.toContain(input.text.trim());
  });
  it('pages only my open and done reminders in the required order', async () => {
    const owner = await user();
    const other = await user();
    const resting = await seed(owner.id, { dueAt: null, nextAt: new Date(`${FUTURE}T09:00:00Z`) });
    const due = await seed(owner.id);
    const done = await seed(owner.id, { dueAt: null, doneAt: DUE });
    await seed(other.id);
    const open = data<{ records: View[]; total: number; size: number; hasNext: boolean }>(
      await request(server).get('/api/me/reminders?size=1').set(bearer(owner.token)).expect(200));
    expect(open).toMatchObject({ total: 2, size: 1, hasNext: true });
    expect(open.records.map((r) => r.id)).toEqual([due.id]);
    const second = data<{ records: View[] }>(await request(server).get('/api/me/reminders?size=1&current=2')
      .set(bearer(owner.token)).expect(200));
    expect(second.records.map((r) => r.id)).toEqual([resting.id]);
    const closed = data<{ records: View[] }>(await request(server).get('/api/me/reminders?state=done')
      .set(bearer(owner.token)).expect(200));
    expect(closed.records.map((r) => r.id)).toEqual([done.id]);
    await request(server).get('/api/me/reminders?state=all').set(bearer(owner.token)).expect(400);
  });

  it('hides a project after access is removed; unchanged projectId is not revalidated and null removes it', async () => {
    const owner = await user();
    const project = data<{ id: string; slug: string }>(await request(server).post('/api/projects').set(bearer(rootToken))
      .send({ name: 'Accessible', slug: 'reminder-accessible', key: 'RAC' }).expect(201));
    await grantRole(db, { type: 'USER', id: owner.id }, 'viewer', project.id);
    const row = data<View>(await post(owner.token, { ...input, projectId: project.id }).expect(201));
    expect(row.project).toEqual({ id: project.id, slug: project.slug });
    await revokeProjectRoles(db, { type: 'USER', id: owner.id }, project.id);
    // Direct fixture writes bypass MembershipService's normal permission-cache invalidation.
    await app.get(MembershipService).invalidatePermissions();
    const updated = data<View>(await patch(owner.token, row.id, { text: 'changed', projectId: project.id }).expect(200));
    expect(updated.project).toBeNull();
    expect((await db.reminder.findUniqueOrThrow({ where: { id: row.id } })).projectId).toBe(project.id);
    await patch(owner.token, row.id, { projectId: null }).expect(200);
    expect((await db.reminder.findUniqueOrThrow({ where: { id: row.id } })).projectId).toBeNull();
  });

  it('refuses a stale acknowledge when a later occurrence becomes due', async () => {
    const owner = await user();
    const row = await seed(owner.id, { repeat: 'monthly', nextAt: new Date(`${FUTURE}T09:00:00Z`) });
    const laterDue = new Date(DUE.getTime() + 86_400_000);
    const repo = app.get(PrismaReminderRepository);
    const read = repo.find.bind(repo);
    const spy = vi.spyOn(repo, 'find').mockImplementationOnce(async (userId, id) => {
      const stale = await read(userId, id);
      await db.reminder.update({ where: { id }, data: { dueAt: laterDue } });
      return stale;
    });
    try {
      await ack(owner.token, row.id).expect(409);
      expect((await db.reminder.findUniqueOrThrow({ where: { id: row.id } })).dueAt).toEqual(laterDue);
      expect(await db.auditEntry.count({ where: { resourceId: row.id } })).toBe(0);
    } finally { spy.mockRestore(); }
  });

  it.each(['patch', 'delete'] as const)('%s holds the row lock against a racing ticker', async (operation) => {
    const owner = await user();
    const expectedNext = new Date(`${FUTURE}T09:00:00Z`);
    const row = await seed(owner.id, { nextAt: expectedNext });
    const repo = app.get(PrismaReminderRepository);
    const lock = repo.lock.bind(repo);
    let reached!: () => void;
    let release!: () => void;
    const locked = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const spy = vi.spyOn(repo, 'lock').mockImplementationOnce(async (userId, id) => {
      const result = await lock(userId, id);
      reached();
      await released;
      return result;
    });
    const mutation = (operation === 'patch'
      ? patch(owner.token, row.id, { date: LATER }) : remove(owner.token, row.id)).then((res) => res);
    let ticking: Promise<boolean> | undefined;
    let tickFinished = false;
    try {
      await Promise.race([locked, mutation.then(() => { throw new Error('request finished without lock'); })]);
      ticking = withTestActor({ type: 'SYSTEM', id: 'seed' }, () => repo.markDue(row.id, expectedNext, expectedNext, null))
        .then((result) => { tickFinished = true; return result; });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(tickFinished).toBe(false);
      release();
      expect((await mutation).status).toBe(operation === 'patch' ? 200 : 204);
      expect(await ticking).toBe(false);
    } finally {
      release();
      await mutation;
      await ticking;
      spy.mockRestore();
    }
  });

  it('serializes simultaneous quota checks and applies the limit on reopen too', async () => {
    const owner = await user();
    await db.reminder.createMany({ data: Array.from({ length: 199 }, () => ({
      userId: owner.id, ...input, time: '09:00', repeat: 'none',
    })) });
    const results = await Promise.all([post(owner.token), post(owner.token)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const done = await seed(owner.id, { dueAt: null, doneAt: DUE });
    await patch(owner.token, done.id, { date: LATER }).expect(409);
    expect((await db.reminder.findUniqueOrThrow({ where: { id: done.id } })).doneAt).toEqual(DUE);
  });

  it.each(['', '   ', 'x'.repeat(501), null])('refuses invalid text %j', async (text) => {
    const owner = await user();
    await post(owner.token, { ...input, text }).expect(400);
  });

  it('no-op patch writes no audit entry and never recomputes an expired unchanged schedule', async () => {
    const owner = await user();
    const row = await seed(owner.id, { text: 'unchanged', date: '2000-01-01' });
    await patch(owner.token, row.id, { text: ' unchanged ', date: row.date, time: row.time,
      timezone: row.timezone, repeat: row.repeat }).expect(200);
    expect(await db.reminder.findUnique({ where: { id: row.id } })).toEqual(row);
    expect(await db.auditEntry.count({ where: { resourceId: row.id } })).toBe(0);
  });

  it.each(['acknowledge', 'delete', 'reschedule'] as const)(
    'AC-15: %s resolves the due notification', async (operation) => {
      const owner = await user();
      const row = await seed(owner.id);
      const notification = await db.notification.create({ data: {
        userId: owner.id, category: 'REMINDER', kind: 'reminder.due', title: 'Reminder',
        link: '/reminders', params: {}, sourceType: 'reminder', sourceId: reminderSourceId(row.id, DUE),
      } });
      if (operation === 'acknowledge') await ack(owner.token, row.id).expect(200);
      if (operation === 'delete') await remove(owner.token, row.id).expect(204);
      if (operation === 'reschedule') await patch(owner.token, row.id, { date: LATER }).expect(200);
      expect(await db.notification.findUnique({ where: { id: notification.id } }))
        .toMatchObject({ resolvedAt: expect.any(Date), readAt: expect.any(Date) });
    },
  );
});

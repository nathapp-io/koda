/**
 * operator-telegram US-008: the digest time a user chooses through `PATCH /me/telegram` (AC-1 .. AC-7)
 * and the digests `TelegramDigestScheduler.scheduleDue` then schedules (AC-8 .. AC-13).
 *
 * One boot without a bot token and with the scheduled sweeps off, so nothing ticks behind a test: the
 * route is exercised over HTTP, the scheduler is called directly at the time each case chooses.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/telegram/telegram-digest-schedule.integration.spec.ts
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import {
  ITelegramLinkRepository,
  TELEGRAM_LINK_REPOSITORY,
} from '../../../src/telegram/domain/telegram.domain';
import { TelegramDigestScheduler } from '../../../src/telegram/telegram-digest.scheduler';
import { nextDigestAt } from '../../../src/telegram/next-digest-at';
import { PrismaTelegramLinkRepository } from '../../../src/telegram/prisma-telegram-link.repository';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { createMemberWithToken } from '../../helpers/user-fixtures';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';
import { canRunDbTests } from '../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const EN = JSON.parse(
  readFileSync(join(__dirname, '../../../src/i18n/en/telegram.json'), 'utf8'),
) as Record<string, unknown>;

const DAY_MS = 24 * 60 * 60 * 1000;

interface LinkView {
  chatName: string;
  linkedAt: string;
  blocked: boolean;
  minimalText: boolean;
  digestEnabled: boolean;
  digestTime: string;
  timezone: string;
  digestNextAt: string | null;
}

interface SettingsBody {
  available: boolean;
  pendingUntil: string | null;
  link: LinkView | null;
}

/** The next `HH:MM` UTC strictly after `after`, computed without the code under test. */
function nextUtcTime(after: Date, hour: number, minute: number): Date {
  const at = new Date(Date.UTC(
    after.getUTCFullYear(),
    after.getUTCMonth(),
    after.getUTCDate(),
    hour,
    minute,
    0,
    0,
  ));
  if (at.getTime() <= after.getTime()) at.setUTCDate(at.getUTCDate() + 1);
  return at;
}

describeIntegration('telegram digest settings and scheduling (PG) (operator-telegram US-008)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let scheduler: TelegramDigestScheduler;
  const previous = {
    TELEGRAM_BOT_TOKEN: process.env['TELEGRAM_BOT_TOKEN'],
    FLEET_SWEEP_ENABLED: process.env['FLEET_SWEEP_ENABLED'],
  };

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const patch = (token: string, body: Record<string, unknown>) =>
    request(server).patch('/api/me/telegram').set(bearer(token)).send(body);

  /** A fresh member of its own for one case, through the real login route. */
  const newUser = async (tag: string): Promise<{ id: string; token: string }> =>
    createMemberWithToken(server, db, { email: `${tag}@telegram.test`, name: tag });

  /** A link row as an earlier connect left it, with the overrides a case needs. */
  const connect = (
    userId: string,
    over: Partial<{
      digestTime: string;
      timezone: string;
      digestNextAt: Date | null;
      digestLastAt: Date | null;
      blockedAt: Date | null;
      minimalText: boolean;
      digestEnabled: boolean;
    }> = {},
  ) =>
    db.telegramLink.create({
      data: {
        userId,
        chatId: '4242',
        chatName: '@ann',
        timezone: 'Asia/Singapore',
        linkedAt: new Date('2027-03-01T10:00:00Z'),
        digestNextAt: new Date('2027-03-02T00:00:00Z'),
        ...over,
      },
    });

  const auditRows = (userId: string) =>
    db.auditEntry.findMany({ where: { key: 'notification.telegram.update', resourceId: userId } });

  const linkRow = (userId: string) =>
    db.telegramLink.findUniqueOrThrow({ where: { userId } });

  /** A member with no login: the scheduler reads the link row only. */
  const member = async (tag: string): Promise<string> => {
    const user = await db.user.create({
      data: { email: `${tag}-${randomUUID()}@telegram.test`, name: tag, passwordHash: 'x' },
    });
    return user.id;
  };

  /** `scheduleDue` as the dispatcher's tick calls it, under the `telegram` system component. */
  const scheduleDue = async (now: Date): Promise<void> => {
    await withTestActor({ type: 'SYSTEM', id: 'telegram' }, () => scheduler.scheduleDue(now));
  };

  const digests = (userId: string) =>
    db.telegramDelivery.findMany({
      where: { userId, kind: 'DIGEST' },
      orderBy: { periodEnd: 'asc' },
    });

  beforeAll(async () => {
    delete process.env['TELEGRAM_BOT_TOKEN'];
    process.env['FLEET_SWEEP_ENABLED'] = 'false';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    scheduler = app.get(TelegramDigestScheduler);
  });

  afterAll(async () => {
    await app?.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(() => {
    if (app) resetThrottle(app);
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it("AC-1: PATCH with digestTime 07:30 and timezone Asia/Singapore answers both and the next 23:30 UTC", async () => {
    const ann = await newUser('ac1');
    await connect(ann.id);

    const before = new Date();
    const body = data<SettingsBody>(
      await patch(ann.token, { digestTime: '07:30', timezone: 'Asia/Singapore' }).expect(200),
    );
    const after = new Date();

    expect(body.link).toMatchObject({ digestTime: '07:30', timezone: 'Asia/Singapore' });
    expect(body.link?.digestNextAt).toMatch(/T23:30:00\.000Z$/);
    const allowed = [
      nextUtcTime(before, 23, 30),
      nextUtcTime(after, 23, 30),
    ].map((at) => at.toISOString());
    expect(allowed).toContain(body.link?.digestNextAt);
  });

  it('AC-2: PATCH digestEnabled false answers digestNextAt null, and a later one with true answers the next digestTime', async () => {
    const ann = await newUser('ac2');
    await connect(ann.id, { digestTime: '08:00', timezone: 'Asia/Singapore' });

    const off = data<SettingsBody>(
      await patch(ann.token, { digestEnabled: false }).expect(200),
    );
    expect(off.link).toMatchObject({ digestEnabled: false, digestNextAt: null });

    const before = new Date();
    const on = data<SettingsBody>(
      await patch(ann.token, { digestEnabled: true }).expect(200),
    );
    const after = new Date();

    expect(on.link?.digestEnabled).toBe(true);
    // 08:00 in Asia/Singapore is 00:00 UTC, the zone has no daylight saving.
    expect(on.link?.digestNextAt).toMatch(/T00:00:00\.000Z$/);
    const allowed = [
      nextUtcTime(before, 0, 0),
      nextUtcTime(after, 0, 0),
    ].map((at) => at.toISOString());
    expect(allowed).toContain(on.link?.digestNextAt);
  });

  it('AC-3: PATCH minimalText true leaves digestNextAt as it was', async () => {
    const ann = await newUser('ac3');
    await connect(ann.id, { digestNextAt: new Date('2030-01-02T00:00:00Z') });

    const body = data<SettingsBody>(
      await patch(ann.token, { minimalText: true }).expect(200),
    );

    expect(body.link).toMatchObject({
      minimalText: true,
      digestNextAt: '2030-01-02T00:00:00.000Z',
    });
    expect((await linkRow(ann.id)).digestNextAt).toEqual(new Date('2030-01-02T00:00:00.000Z'));
  });

  it('AC-4: PATCH with digestTime 24:00 answers 400 and changes nothing', async () => {
    const ann = await newUser('ac4');
    await connect(ann.id);

    const res = await patch(ann.token, { digestTime: '24:00' }).expect(400);

    expect(res.body.ret).toBe(-2);
    expect(await linkRow(ann.id)).toMatchObject({ digestTime: '08:00' });
    expect(await auditRows(ann.id)).toEqual([]);
  });

  it('AC-5: PATCH with an unknown time zone answers 400 and changes nothing', async () => {
    const ann = await newUser('ac5');
    await connect(ann.id);

    const res = await patch(ann.token, { timezone: 'Mars/Base' }).expect(400);

    expect(res.body.ret).toBe(-2);
    expect(res.body.message).toBe(
      (EN['timezone'] as Record<string, string>)['-2']?.replace('{reason}', 'unknown timezone "Mars/Base"'),
    );
    expect(await linkRow(ann.id)).toMatchObject({ timezone: 'Asia/Singapore' });
    expect(await auditRows(ann.id)).toEqual([]);
  });

  it('B6: a PATCH with an explicit null in a setting answers 400 and changes nothing', async () => {
    const ann = await newUser('null-fields');
    await connect(ann.id, { minimalText: false, digestTime: '08:00', timezone: 'Asia/Singapore' });

    for (const body of [{ minimalText: null }, { digestEnabled: null }, { digestTime: null }, { timezone: null }]) {
      const res = await patch(ann.token, body).expect(400);
      expect(res.body.ret).toBe(-2);
    }

    expect(await linkRow(ann.id)).toMatchObject({
      minimalText: false,
      digestEnabled: true,
      digestTime: '08:00',
      timezone: 'Asia/Singapore',
    });
    expect(await auditRows(ann.id)).toEqual([]);
  });

  it('AC-6: PATCH without a link answers 404', async () => {
    const ann = await newUser('ac6');

    const res = await patch(ann.token, { digestTime: '07:30' }).expect(404);

    expect(res.body.ret).toBe(404);
    expect(res.body.message).toBe(EN['404']);
    expect(await auditRows(ann.id)).toEqual([]);
  });

  it('AC-7: a PATCH of timezone and digestTime leaves one audit entry with the summary fields: digestTime, timezone', async () => {
    const ann = await newUser('ac7');
    await connect(ann.id);

    await patch(ann.token, { timezone: 'Europe/Berlin', digestTime: '07:30' }).expect(200);

    const rows = await auditRows(ann.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({
      key: 'notification.telegram.update',
      resourceType: 'user',
      resourceId: ann.id,
      summary: 'fields: digestTime, timezone',
    }));
  });

  it('a PATCH with no fields answers the settings as they are', async () => {
    const ann = await newUser('ac8-empty');
    await connect(ann.id, { digestNextAt: new Date('2030-01-02T00:00:00Z') });

    const body = data<SettingsBody>(await patch(ann.token, {}).expect(200));

    expect(body.link).toMatchObject({
      digestTime: '08:00',
      timezone: 'Asia/Singapore',
      digestNextAt: '2030-01-02T00:00:00.000Z',
    });
    expect(await auditRows(ann.id)).toHaveLength(1);
  });

  it('F1: two concurrent schedule changes leave digestNextAt consistent with the final digestTime and timezone', async () => {
    const ann = await newUser('concurrent');
    await connect(ann.id, { digestTime: '08:00', timezone: 'Asia/Singapore' });
    const repo = app.get(PrismaTelegramLinkRepository, { strict: false });
    const write = repo.updateSettings.bind(repo);
    let writes = 0;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const spy = vi.spyOn(repo, 'updateSettings').mockImplementation(async (input) => {
      writes += 1;
      // The first change holds its transaction open after it read the link, so the second change
      // starts while the first is still in flight.
      if (writes === 1) await gate;
      return write(input);
    });

    const start = new Date();
    try {
      // `.then` starts the request; awaiting would end the interleaving before it begins.
      const first = patch(ann.token, { digestTime: '07:30' }).expect(200).then((res) => res);
      while (writes === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      const second = patch(ann.token, { timezone: 'Europe/Berlin' }).expect(200).then((res) => res);
      // Let the second request reach the database before the first commits.
      await new Promise((resolve) => setTimeout(resolve, 100));
      releaseFirst();
      await Promise.all([first, second]);
    } finally {
      releaseFirst();
      spy.mockRestore();
    }
    const end = new Date();

    const link = await linkRow(ann.id);
    expect(link.digestTime).toBe('07:30');
    expect(link.timezone).toBe('Europe/Berlin');
    const allowed = [start, end].map((at) => nextDigestAt('07:30', 'Europe/Berlin', at).toISOString());
    expect(allowed).toContain(link.digestNextAt?.toISOString());
    // The stale pairing of the first change's time with the old zone would be 23:30 UTC.
    expect(link.digestNextAt).not.toEqual(nextDigestAt('07:30', 'Asia/Singapore', start));
  });

  it('AC-8: scheduleDue adds one DIGEST row and moves digestNextAt to the next time after now', async () => {
    const userId = await member('ac8');
    await connect(userId, {
      digestTime: '08:00',
      timezone: 'Asia/Singapore',
      digestNextAt: new Date('2027-06-15T00:00:00Z'),
    });
    const now = new Date('2027-06-15T12:00:00Z');

    await scheduleDue(now);

    const rows = await digests(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'PENDING', periodEnd: now, dueAt: now });
    const link = await linkRow(userId);
    // 08:00 in Asia/Singapore is 00:00 UTC; the next one after 12:00 UTC is the following day.
    expect(link.digestNextAt).toEqual(new Date('2027-06-16T00:00:00Z'));
    expect(link.digestLastAt).toEqual(now);
  });

  it('AC-9: a second scheduleDue with the same now adds no row', async () => {
    const userId = await member('ac9');
    await connect(userId, { digestNextAt: new Date('2027-06-15T00:00:00Z') });
    const now = new Date('2027-06-15T12:00:00Z');

    await scheduleDue(now);
    await scheduleDue(now);

    expect(await digests(userId)).toHaveLength(1);
  });

  it('a link whose digestNextAt changed after the read is not moved and adds no row', async () => {
    const userId = await member('guard');
    const read = new Date('2027-06-15T00:00:00Z');
    await connect(userId, { digestNextAt: read });
    const links = app.get<ITelegramLinkRepository>(TELEGRAM_LINK_REPOSITORY, { strict: false });
    const firstTick = await withTestActor({ type: 'SYSTEM', id: 'telegram' }, () =>
      links.moveDigest({
        userId,
        expectedNextAt: read,
        nextNextAt: new Date('2027-06-16T00:00:00Z'),
        now: new Date('2027-06-15T12:00:00Z'),
      }),
    );
    // The second tick still holds the `digestNextAt` both read.
    const secondTick = await withTestActor({ type: 'SYSTEM', id: 'telegram' }, () =>
      links.moveDigest({
        userId,
        expectedNextAt: read,
        nextNextAt: new Date('2027-06-16T00:00:00Z'),
        now: new Date('2027-06-15T12:00:01Z'),
      }),
    );

    expect(firstTick).toBe(true);
    expect(secondTick).toBe(false);
    expect((await linkRow(userId)).digestLastAt).toEqual(new Date('2027-06-15T12:00:00Z'));
  });

  it('AC-10: the first digest has a periodStart 24 hours before now, and the next one starts at the periodEnd of the first', async () => {
    const userId = await member('ac10');
    await connect(userId, {
      digestTime: '08:00',
      timezone: 'Asia/Singapore',
      digestNextAt: new Date('2027-06-15T00:00:00Z'),
    });
    const first = new Date('2027-06-15T12:00:00Z');
    const second = new Date('2027-06-16T00:00:05Z');

    await scheduleDue(first);
    await db.telegramDelivery.updateMany({ where: { userId, kind: 'DIGEST' }, data: { status: 'SENT' } });
    await scheduleDue(second);

    const rows = await digests(userId);
    expect(rows).toHaveLength(2);
    expect(rows[0].periodStart).toEqual(new Date(first.getTime() - DAY_MS));
    expect(rows[0].periodEnd).toEqual(first);
    expect(rows[1].periodStart).toEqual(first);
    expect(rows[1].periodEnd).toEqual(second);
  });

  it('a digest that was never sent is replaced by the next one, which covers its period too', async () => {
    const userId = await member('unsent');
    await connect(userId, {
      digestTime: '08:00',
      timezone: 'Asia/Singapore',
      digestNextAt: new Date('2027-06-15T00:00:00Z'),
    });
    const first = new Date('2027-06-15T12:00:00Z');
    const second = new Date('2027-06-16T00:00:05Z');

    await scheduleDue(first);
    await scheduleDue(second);

    const rows = await digests(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0].periodStart).toEqual(new Date(first.getTime() - DAY_MS));
    expect(rows[0].periodEnd).toEqual(second);
  });

  it('AC-11: a link whose digestLastAt is 10 days old gets one row with a periodStart 7 days before now', async () => {
    const userId = await member('ac11');
    const now = new Date('2027-06-15T12:00:00Z');
    await connect(userId, {
      digestNextAt: new Date('2027-06-15T00:00:00Z'),
      digestLastAt: new Date(now.getTime() - 10 * DAY_MS),
    });

    await scheduleDue(now);

    const rows = await digests(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0].periodStart).toEqual(new Date(now.getTime() - 7 * DAY_MS));
  });

  it('AC-12: scheduleDue adds no row for a blocked link', async () => {
    const userId = await member('ac12');
    const past = new Date('2027-06-15T00:00:00Z');
    await connect(userId, {
      digestNextAt: past,
      blockedAt: new Date('2027-06-01T00:00:00Z'),
    });

    await scheduleDue(new Date('2027-06-15T12:00:00Z'));

    expect(await digests(userId)).toEqual([]);
    expect((await linkRow(userId)).digestNextAt).toEqual(past);
  });

  it('AC-13: scheduleDue deletes the user DIGEST rows older than 30 days', async () => {
    const userId = await member('ac13');
    const otherId = await member('ac13-other');
    const now = new Date('2027-06-15T12:00:00Z');
    await connect(userId, { digestNextAt: new Date('2027-06-15T00:00:00Z') });
    const old = new Date(now.getTime() - 31 * DAY_MS);
    const recent = new Date(now.getTime() - 29 * DAY_MS);
    const delivery = (kind: 'DIGEST' | 'NOTIFICATION', id: string, createdAt: Date) =>
      db.telegramDelivery.create({
        data: { userId: id, kind, status: 'SENT', dueAt: createdAt, sentAt: createdAt, createdAt },
      });
    const oldDigest = await delivery('DIGEST', userId, old);
    const recentDigest = await delivery('DIGEST', userId, recent);
    const oldNotification = await delivery('NOTIFICATION', userId, old);
    const otherUsersOld = await delivery('DIGEST', otherId, old);

    await scheduleDue(now);

    const ids = (await digests(userId)).map((row) => row.id);
    expect(ids).not.toContain(oldDigest.id);
    expect(ids).toContain(recentDigest.id);
    expect(await db.telegramDelivery.count({ where: { id: oldNotification.id } })).toBe(1);
    expect(await db.telegramDelivery.count({ where: { id: otherUsersOld.id } })).toBe(1);
  });
});

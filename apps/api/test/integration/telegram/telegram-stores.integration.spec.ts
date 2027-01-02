/**
 * operator-telegram US-002: the `TelegramLink`, `TelegramLinkCode` and `TelegramDelivery` stores
 * against PostgreSQL. AC-1..AC-15, and the methods the later stories call (`find`, `pendingCode`,
 * `hasPendingCode`, `disconnect`, `settle`).
 *
 * Run: cd apps/api && bun run test:scoped test/integration/telegram/telegram-stores.integration.spec.ts
 */
import { randomUUID } from 'crypto';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { Test, TestingModule } from '@nestjs/testing';
import { AppFactory, NathApplication } from '@nathapp/nestjs-app';
import { AppModule } from '../../../src/app.module';
import { PrismaClient } from '../../../src/generated/prisma/client';
import {
  ITelegramDeliveryRepository,
  ITelegramLinkRepository,
  TELEGRAM_DELIVERY_REPOSITORY,
  TELEGRAM_LINK_REPOSITORY,
} from '../../../src/telegram/domain/telegram.domain';
import { asTestActor, expectGuardActive, fixtureDb } from '../../helpers/action-context';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';
import { createTestPrismaClient } from '../../helpers/test-prisma';
import { backendPid, waitForBlockedWrite } from '../../helpers/wait-for-blocked-write';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const T0 = new Date('2027-03-01T10:00:00Z');
const min = (n: number): Date => new Date(T0.getTime() + n * 60_000);

describeIntegration('telegram stores (PG) (operator-telegram US-002)', () => {
  let nest: TestingModule;
  let app: NathApplication;
  let db: PrismaClient;
  let links: ITelegramLinkRepository;
  let deliveries: ITelegramDeliveryRepository;

  const makeUser = async (): Promise<string> => {
    const user = await db.user.create({ data: { email: `tg-${randomUUID()}@k.t`, passwordHash: 'x' } });
    return user.id;
  };

  const makeNotification = async (userId: string): Promise<string> => {
    const notification = await db.notification.create({
      data: {
        userId,
        category: 'ASSIGNED',
        kind: 'ticket_assigned',
        title: 'ticket assigned',
        link: '/tickets/1',
        sourceType: 'ticket_event',
        sourceId: randomUUID(),
      },
    });
    return notification.id;
  };

  /** A notification with its queued message: the shape the outbox writer leaves behind. */
  const queueOne = async (dueAt: Date = T0): Promise<string> => {
    const userId = await makeUser();
    const notificationId = await makeNotification(userId);
    await deliveries.queueNotifications([{ notificationId, userId, dueAt }]);
    return notificationId;
  };

  beforeAll(async () => {
    await resetDb();
    nest = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const created = AppFactory.useApp(nest.createNestApplication(new FastifyAdapter()));
    await created.init();
    app = created;
    db = fixtureDb(created);
    // The two tokens are private to `TelegramCoreModule`: no module exports them, so the spec resolves
    // them from the container the way the container does. Every store call writes as the system
    // component the later stories run under; `seed` stands in for the request or tick of this story.
    const actor = { type: 'SYSTEM', id: 'seed' } as const;
    links = asTestActor(created.get<ITelegramLinkRepository>(TELEGRAM_LINK_REPOSITORY, { strict: false }), actor);
    deliveries = asTestActor(
      created.get<ITelegramDeliveryRepository>(TELEGRAM_DELIVERY_REPOSITORY, { strict: false }),
      actor,
    );
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    // `claimDue`, `hasPendingCode` and `owedBlocks` scan their whole table, so every case starts from
    // empty stores.
    await db.telegramDelivery.deleteMany();
    await db.telegramLinkCode.deleteMany();
    await db.telegramBlockObligation.deleteMany();
    await db.telegramLink.deleteMany();
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-1: takeCode answers the user and time zone of an unexpired code', async () => {
    const userId = await makeUser();
    const codeHash = randomUUID();
    await links.saveCode({ userId, codeHash, timezone: 'Asia/Singapore', expiresAt: min(5) });

    expect(await links.takeCode(codeHash, T0)).toEqual({ userId, timezone: 'Asia/Singapore' });
  });

  it('AC-2: a second takeCode with the same hash answers null', async () => {
    const userId = await makeUser();
    const codeHash = randomUUID();
    await links.saveCode({ userId, codeHash, timezone: 'UTC', expiresAt: min(5) });
    expect(await links.takeCode(codeHash, T0)).toEqual({ userId, timezone: 'UTC' });

    expect(await links.takeCode(codeHash, T0)).toBeNull();
  });

  it('AC-3: takeCode answers null for a code that has expired', async () => {
    const userId = await makeUser();
    const codeHash = randomUUID();
    await links.saveCode({ userId, codeHash, timezone: 'UTC', expiresAt: min(-1) });

    expect(await links.takeCode(codeHash, T0)).toBeNull();
  });

  it('AC-4: saveCode for a user with a code makes the earlier hash answer null in takeCode', async () => {
    const userId = await makeUser();
    const earlier = randomUUID();
    const later = randomUUID();
    await links.saveCode({ userId, codeHash: earlier, timezone: 'UTC', expiresAt: min(5) });
    await links.saveCode({ userId, codeHash: later, timezone: 'Asia/Tokyo', expiresAt: min(5) });

    expect(await links.takeCode(earlier, T0)).toBeNull();
    expect(await links.takeCode(later, T0)).toEqual({ userId, timezone: 'Asia/Tokyo' });
  });

  it('AC-5: connect for a user without a link stores minimalText false, digestEnabled true and digestTime 08:00', async () => {
    const userId = await makeUser();

    await links.connect({
      userId,
      chatId: '42',
      chatName: '@ann',
      timezone: 'Asia/Singapore',
      digestNextAt: min(120),
      now: T0,
    });

    expect(await db.telegramLink.findUnique({ where: { userId } })).toEqual(
      expect.objectContaining({
        chatId: '42',
        chatName: '@ann',
        timezone: 'Asia/Singapore',
        linkedAt: T0,
        blockedAt: null,
        minimalText: false,
        digestEnabled: true,
        digestTime: '08:00',
        digestNextAt: min(120),
        digestLastAt: null,
      }),
    );
  });

  it('AC-6: connect for a blocked link stores the new chat, clears blockedAt, keeps its settings and holds a null digestNextAt when its digest is off', async () => {
    const userId = await makeUser();
    await db.telegramLink.create({
      data: {
        userId,
        chatId: '1',
        chatName: 'old chat',
        timezone: 'Europe/Berlin',
        linkedAt: min(-100),
        blockedAt: min(-5),
        minimalText: true,
        digestEnabled: false,
        digestTime: '07:30',
        digestNextAt: min(-10),
      },
    });

    await links.connect({
      userId,
      chatId: '2',
      chatName: '@new',
      timezone: 'Asia/Tokyo',
      digestNextAt: min(180),
      now: T0,
    });

    expect(await db.telegramLink.findUnique({ where: { userId } })).toEqual(
      expect.objectContaining({
        chatId: '2',
        chatName: '@new',
        timezone: 'Asia/Tokyo',
        linkedAt: T0,
        blockedAt: null,
        minimalText: true,
        digestEnabled: false,
        digestTime: '07:30',
        digestNextAt: null,
      }),
    );
  });

  it('connect gives an existing link with its digest on the new digestNextAt', async () => {
    const userId = await makeUser();
    await links.connect({
      userId,
      chatId: '1',
      chatName: 'old chat',
      timezone: 'UTC',
      digestNextAt: min(-10),
      now: min(-100),
    });

    await links.connect({
      userId,
      chatId: '2',
      chatName: '@new',
      timezone: 'Asia/Tokyo',
      digestNextAt: min(180),
      now: T0,
    });

    expect(await db.telegramLink.findUnique({ where: { userId } })).toEqual(
      expect.objectContaining({
        chatId: '2',
        digestEnabled: true,
        digestTime: '08:00',
        digestNextAt: min(180),
      }),
    );
  });

  it('connect keeps digestNextAt null when a concurrent change turns the digest off', async () => {
    const userId = await makeUser();
    await links.connect({
      userId,
      chatId: '1',
      chatName: 'old chat',
      timezone: 'UTC',
      digestNextAt: min(60),
      now: min(-10),
    });

    // The settings write that turns the digest off, held open across the connect below: while it is
    // uncommitted, the switch still reads as on to anyone who reads it before writing.
    const settingsDb = createTestPrismaClient();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let lockTaken = (): void => {};
    const locked = new Promise<void>((resolve) => { lockTaken = resolve; });
    let holdingPid = 0;
    const settings = settingsDb.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE "TelegramLink" SET "digestEnabled" = false, "digestNextAt" = NULL WHERE "userId" = ${userId}`;
      // The pid is read once the row lock is held, so the probe below waits for this very backend.
      holdingPid = await backendPid(tx);
      lockTaken();
      await held;
    });
    let connecting: Promise<void> | undefined;
    try {
      await locked;
      connecting = links.connect({
        userId,
        chatId: '2',
        chatName: '@new',
        timezone: 'Asia/Tokyo',
        digestNextAt: min(180),
        now: T0,
      });
      // The settings transaction holds the row, so `connect` reaches its write and waits on it.
      await waitForBlockedWrite(settingsDb, holdingPid, connecting, 'the connect');
      release();
      await Promise.all([connecting, settings]);
    } finally {
      release();
      await settings.catch(() => undefined);
      await settingsDb.$disconnect();
    }

    expect(await db.telegramLink.findUnique({ where: { userId } })).toEqual(
      expect.objectContaining({
        chatId: '2',
        chatName: '@new',
        timezone: 'Asia/Tokyo',
        linkedAt: T0,
        blockedAt: null,
        digestEnabled: false,
        digestNextAt: null,
      }),
    );
  });

  it('AC-7: connectedUserIds leaves out a user with a blocked link and one without a link', async () => {
    const connected = await makeUser();
    const blocked = await makeUser();
    const unlinked = await makeUser();
    await links.connect({
      userId: connected,
      chatId: '1',
      chatName: '@a',
      timezone: 'UTC',
      digestNextAt: min(60),
      now: T0,
    });
    await db.telegramLink.create({
      data: {
        userId: blocked,
        chatId: '2',
        chatName: '@b',
        timezone: 'UTC',
        linkedAt: T0,
        blockedAt: min(-1),
      },
    });

    expect(await links.connectedUserIds([connected, blocked, unlinked, randomUUID()])).toEqual(new Set([connected]));
  });

  it('connectedUserIds answers an empty set for an empty list', async () => {
    expect(await links.connectedUserIds([])).toEqual(new Set());
  });

  it('AC-8: block with another chat id than the link has answers false and leaves the link unblocked', async () => {
    const userId = await makeUser();
    await links.connect({
      userId,
      chatId: '42',
      chatName: '@ann',
      timezone: 'UTC',
      digestNextAt: min(60),
      now: T0,
    });

    expect(await links.block(userId, '43', T0)).toBe(false);
    expect((await db.telegramLink.findUnique({ where: { userId } }))?.blockedAt).toBeNull();
  });

  it('block with the chat of the link stores blockedAt and answers true', async () => {
    const userId = await makeUser();
    await links.connect({
      userId,
      chatId: '42',
      chatName: '@ann',
      timezone: 'UTC',
      digestNextAt: min(60),
      now: T0,
    });

    expect(await links.block(userId, '42', T0)).toBe(true);
    expect((await db.telegramLink.findUnique({ where: { userId } }))?.blockedAt).toEqual(T0);
  });

  it('B12: block with the linkedAt of an earlier connection of the same chat answers false and leaves the link unblocked', async () => {
    const userId = await makeUser();
    // The user connected the same chat again: same chatId, a newer linkedAt.
    await links.connect({
      userId,
      chatId: '42',
      chatName: '@ann',
      timezone: 'UTC',
      digestNextAt: min(60),
      now: T0,
    });

    expect(await links.block(userId, '42', min(5), min(-60))).toBe(false);
    expect((await db.telegramLink.findUnique({ where: { userId } }))?.blockedAt).toBeNull();
    // The version the link does have is blocked.
    expect(await links.block(userId, '42', min(5), T0)).toBe(true);
    expect((await db.telegramLink.findUnique({ where: { userId } }))?.blockedAt).toEqual(min(5));
  });

  it('B1: oweBlock keeps a refused connection until it is cleared, and a repeat replaces the user\'s obligation', async () => {
    const userId = await makeUser();
    const earlier = { userId, chatId: '42', linkedAt: min(-60) };
    const later = { userId, chatId: '43', linkedAt: T0 };

    expect(await links.owedBlocks(20)).toEqual([]);

    await links.oweBlock(earlier);
    expect(await links.owedBlocks(20)).toEqual([earlier]);

    await links.oweBlock(later);
    expect(await links.owedBlocks(20)).toEqual([later]);

    expect(await links.clearOwedBlock(earlier)).toBe(false);
    expect(await links.owedBlocks(20)).toEqual([later]);
    expect(await links.clearOwedBlock(later)).toBe(true);
    expect(await links.owedBlocks(20)).toEqual([]);
  });

  it('D-3: owedBlocks pages by userId and resumes even after the cursor row was cleared', async () => {
    const first = await makeUser();
    const second = await makeUser();
    const firstAt = new Date(T0.getTime() + 1000);
    const secondAt = new Date(T0.getTime() + 2000);

    await db.telegramBlockObligation.create({
      data: { userId: second, chatId: '2', linkedAt: secondAt, createdAt: secondAt },
    });
    await db.telegramBlockObligation.create({
      data: { userId: first, chatId: '1', linkedAt: firstAt, createdAt: firstAt },
    });

    const sorted = [first, second].sort();
    const owed = await links.owedBlocks(1);
    expect(owed.map((obligation) => obligation.userId)).toEqual([sorted[0]]);
    expect(await links.owedBlock(sorted[1])).toEqual(expect.objectContaining({ userId: sorted[1] }));
    expect(owed).toHaveLength(1);
    await links.clearOwedBlock(owed[0]);
    const next = await links.owedBlocks(1, sorted[0]);
    expect(next.map((obligation) => obligation.userId)).toEqual([sorted[1]]);
    expect(await links.owedBlocks(1, sorted[1])).toEqual([]);
  });

  it('AC-9: queueNotifications twice for one notification leaves one TelegramDelivery row', async () => {
    const userId = await makeUser();
    const notificationId = await makeNotification(userId);
    const rows = [{ notificationId, userId, dueAt: T0 }];

    await deliveries.queueNotifications(rows);
    await deliveries.queueNotifications(rows);

    expect(await db.telegramDelivery.count({ where: { notificationId } })).toBe(1);
    expect(await db.telegramDelivery.findFirst({ where: { notificationId } })).toEqual(
      expect.objectContaining({ kind: 'NOTIFICATION', userId, status: 'PENDING', attempts: 0, dueAt: T0 }),
    );
  });

  it('AC-10: claimDue answers a due PENDING row as SENDING with attempts 1, and a second claimDue right after answers nothing', async () => {
    const notificationId = await queueOne(T0);
    const [claimed] = await deliveries.claimDue(T0, 20, ['NOTIFICATION']);

    expect(claimed).toEqual(
      expect.objectContaining({
        notificationId,
        kind: 'NOTIFICATION',
        status: 'SENDING',
        attempts: 1,
        lockedUntil: min(2),
      }),
    );
    expect(await deliveries.claimDue(T0, 20, ['NOTIFICATION'])).toEqual([]);
  });

  it('AC-11: claimDue answers a SENDING row whose lockedUntil has passed', async () => {
    const userId = await makeUser();
    const stuck = await db.telegramDelivery.create({
      data: { userId, kind: 'NOTIFICATION', status: 'SENDING', attempts: 1, dueAt: min(-10), lockedUntil: min(-1) },
    });

    const claimed = await deliveries.claimDue(T0, 20, ['NOTIFICATION']);

    expect(claimed).toEqual([expect.objectContaining({ id: stuck.id, status: 'SENDING', attempts: 2 })]);
  });

  it('AC-12: claimDue with the limit 2 over three due rows answers the two with the oldest dueAt', async () => {
    const queued: string[] = [];
    for (const dueAt of [min(-3), min(-2), min(-1)]) {
      const userId = await makeUser();
      const notificationId = await makeNotification(userId);
      await deliveries.queueNotifications([{ notificationId, userId, dueAt }]);
      queued.push(notificationId);
    }

    const claimed = await deliveries.claimDue(T0, 2, ['NOTIFICATION']);

    expect(claimed.map((row) => row.notificationId)).toEqual(queued.slice(0, 2));
  });

  it('AC-13: retryAt sets a claimed row to PENDING with the given dueAt and an error of at most 500 characters', async () => {
    await queueOne(T0);
    const [claimed] = await deliveries.claimDue(T0, 20, ['NOTIFICATION']);
    const claimedId = claimed?.id ?? '';
    expect(claimedId).not.toBe('');

    await deliveries.retryAt(claimedId, min(7), 'x'.repeat(2000));

    const stored = await db.telegramDelivery.findUnique({ where: { id: claimedId } });
    expect(stored).toEqual(expect.objectContaining({ status: 'PENDING', dueAt: min(7), lockedUntil: null }));
    expect(stored?.lastError).toHaveLength(500);
  });

  it('release sets a claimed row to PENDING and gives back the attempt its claim counted', async () => {
    await queueOne(T0);
    const [claimed] = await deliveries.claimDue(T0, 20, ['NOTIFICATION']);
    expect(claimed?.attempts).toBe(1);

    await deliveries.release(claimed?.id ?? '', min(1), 'bot_refused');

    const stored = await db.telegramDelivery.findUnique({ where: { id: claimed?.id ?? '' } });
    expect(stored).toEqual(expect.objectContaining({
      status: 'PENDING', attempts: 0, dueAt: min(1), lockedUntil: null, lastError: 'bot_refused',
    }));
  });

  it('dropWaitingDigests deletes only the digests of the user that wait, and answers the earliest start', async () => {
    const userId = await makeUser();
    const other = await makeUser();
    for (const [user, start] of [[userId, min(-20)], [userId, min(-30)], [other, min(-40)]] as const) {
      await deliveries.queueDigest({ userId: user, periodStart: start, periodEnd: T0, dueAt: T0 });
    }
    const sent = await db.telegramDelivery.create({ data: { userId, kind: 'DIGEST', status: 'SENT', periodStart: min(-50), periodEnd: T0, dueAt: T0 } });

    expect(await deliveries.dropWaitingDigests(userId)).toEqual(min(-30));
    expect(await deliveries.dropWaitingDigests(userId)).toBeNull();

    const left = await db.telegramDelivery.findMany({ where: { kind: 'DIGEST', userId: { in: [userId, other] } } });
    expect(left.map((row) => row.id).includes(sent.id)).toBe(true);
    expect(left.map((row) => row.userId).sort()).toEqual([userId, other].sort());
  });

  it('AC-14: deleting a notification deletes its TelegramDelivery row', async () => {
    const userId = await makeUser();
    const notificationId = await makeNotification(userId);
    await deliveries.queueNotifications([{ notificationId, userId, dueAt: T0 }]);
    expect(await db.telegramDelivery.count({ where: { notificationId } })).toBe(1);

    await db.notification.delete({ where: { id: notificationId } });

    expect(await db.telegramDelivery.count({ where: { notificationId } })).toBe(0);
  });

  it('AC-15: claimDue(now, 20, [NOTIFICATION]) leaves a due DIGEST row PENDING', async () => {
    const userId = await makeUser();
    const digest = await db.telegramDelivery.create({
      data: { userId, kind: 'DIGEST', dueAt: min(-1), periodStart: min(-1440), periodEnd: T0 },
    });

    expect(await deliveries.claimDue(T0, 20, ['NOTIFICATION'])).toEqual([]);
    expect((await db.telegramDelivery.findUnique({ where: { id: digest.id } }))?.status).toBe('PENDING');

    // The same row is the dispatcher's when it asks for digests.
    expect((await deliveries.claimDue(T0, 20, ['DIGEST'])).map((row) => row.id)).toEqual([digest.id]);
  });

  it('claimDue takes the rows of every kind it asks for', async () => {
    const userId = await makeUser();
    const notificationId = await makeNotification(userId);
    await deliveries.queueNotifications([{ notificationId, userId, dueAt: min(-2) }]);
    const digest = await db.telegramDelivery.create({
      data: { userId, kind: 'DIGEST', dueAt: min(-1), periodStart: min(-1440), periodEnd: T0 },
    });

    const claimed = await deliveries.claimDue(T0, 20, ['NOTIFICATION', 'DIGEST']);

    expect(claimed.map((row) => row.kind)).toEqual(['NOTIFICATION', 'DIGEST']);
    expect(claimed.map((row) => row.id)).toContain(digest.id);
  });

  it('find answers the link of the user and null for a user without one', async () => {
    const userId = await makeUser();
    expect(await links.find(userId)).toBeNull();

    await links.connect({
      userId,
      chatId: '42',
      chatName: '@ann',
      timezone: 'Asia/Singapore',
      digestNextAt: min(120),
      now: T0,
    });

    expect(await links.find(userId)).toEqual({
      userId,
      chatId: '42',
      chatName: '@ann',
      linkedAt: T0,
      blockedAt: null,
      minimalText: false,
      digestEnabled: true,
      digestTime: '08:00',
      timezone: 'Asia/Singapore',
      digestNextAt: min(120),
      digestLastAt: null,
    });
  });

  it('pendingCode answers the expiry of an unexpired code and null otherwise', async () => {
    const userId = await makeUser();
    expect(await links.pendingCode(userId, T0)).toBeNull();

    await links.saveCode({ userId, codeHash: randomUUID(), timezone: 'UTC', expiresAt: min(10) });

    expect(await links.pendingCode(userId, T0)).toEqual(min(10));
    expect(await links.pendingCode(userId, min(10))).toBeNull();
  });

  it('hasPendingCode is true only while some unexpired code waits', async () => {
    expect(await links.hasPendingCode(T0)).toBe(false);
    const userId = await makeUser();

    await links.saveCode({ userId, codeHash: randomUUID(), timezone: 'UTC', expiresAt: min(10) });

    expect(await links.hasPendingCode(T0)).toBe(true);
    expect(await links.hasPendingCode(min(10))).toBe(false);
  });

  it('disconnect deletes the link and the code, and answers false when there was neither', async () => {
    const userId = await makeUser();
    expect(await links.disconnect(userId)).toBe(false);

    await links.connect({
      userId,
      chatId: '42',
      chatName: '@ann',
      timezone: 'UTC',
      digestNextAt: min(60),
      now: T0,
    });
    await links.saveCode({ userId, codeHash: randomUUID(), timezone: 'UTC', expiresAt: min(10) });

    expect(await links.disconnect(userId)).toBe(true);
    expect(await links.find(userId)).toBeNull();
    expect(await links.pendingCode(userId, T0)).toBeNull();
    expect(await links.disconnect(userId)).toBe(false);
  });

  it('settle stores SENT with its time, SKIPPED with its reason and FAILED with an error of at most 500 characters', async () => {
    const userId = await makeUser();
    const claimed = (kind: 'NOTIFICATION' | 'DIGEST') =>
      db.telegramDelivery.create({
        data: { userId, kind, status: 'SENDING', attempts: 1, dueAt: min(-1), lockedUntil: min(1) },
      });

    const sent = await claimed('NOTIFICATION');
    await deliveries.settle(sent.id, { status: 'SENT' }, T0);
    expect(await db.telegramDelivery.findUnique({ where: { id: sent.id } })).toEqual(
      expect.objectContaining({ status: 'SENT', sentAt: T0, lockedUntil: null, lastError: null }),
    );

    const skipped = await claimed('DIGEST');
    await deliveries.settle(skipped.id, { status: 'SKIPPED', reason: 'NO_CHAT' }, T0);
    expect(await db.telegramDelivery.findUnique({ where: { id: skipped.id } })).toEqual(
      expect.objectContaining({ status: 'SKIPPED', skipReason: 'NO_CHAT', lockedUntil: null }),
    );

    const failed = await claimed('NOTIFICATION');
    await deliveries.settle(failed.id, { status: 'FAILED', reason: 'y'.repeat(900) }, T0);
    const stored = await db.telegramDelivery.findUnique({ where: { id: failed.id } });
    expect(stored).toEqual(expect.objectContaining({ status: 'FAILED', lockedUntil: null }));
    expect(stored?.lastError).toHaveLength(500);
    expect(stored?.sentAt).toBeNull();
  });

  it('claimDue answers nothing for an empty kind list and queueNotifications ignores an empty list', async () => {
    await queueOne(min(-1));

    expect(await deliveries.claimDue(T0, 20, [])).toEqual([]);
    expect(await db.telegramDelivery.count({ where: { status: 'SENDING' } })).toBe(0);
    await expect(deliveries.queueNotifications([])).resolves.toBeUndefined();
  });

  it('content answers the notification of a NOTIFICATION row and that its user may be told', async () => {
    const notificationId = await queueOne(T0);
    const [claimed] = await deliveries.claimDue(T0, 20, ['NOTIFICATION']);
    if (claimed === undefined) throw new Error('no row was claimed');

    expect(claimed.notificationId).toBe(notificationId);
    expect(await deliveries.content(claimed)).toEqual({
      userDisabled: false,
      notification: {
        projectId: null,
        category: 'ASSIGNED',
        title: 'ticket assigned',
        body: null,
        link: '/tickets/1',
        readAt: null,
      },
    });
  });

  it('content answers userDisabled for a disabled user and for a missing one', async () => {
    const userId = await makeUser();
    const notificationId = await makeNotification(userId);
    await deliveries.queueNotifications([{ notificationId, userId, dueAt: T0 }]);
    const [claimed] = await deliveries.claimDue(T0, 20, ['NOTIFICATION']);
    if (claimed === undefined) throw new Error('no row was claimed');

    await db.user.update({ where: { id: userId }, data: { disabled: true } });
    expect(await deliveries.content(claimed)).toEqual(
      expect.objectContaining({
        userDisabled: true,
        notification: expect.objectContaining({ title: 'ticket assigned' }),
      }),
    );

    await db.user.delete({ where: { id: userId } });
    expect(await deliveries.content(claimed)).toEqual({ userDisabled: true, notification: null });
  });

  it('content answers a null notification for a DIGEST row', async () => {
    const userId = await makeUser();
    await db.telegramDelivery.create({
      data: { userId, kind: 'DIGEST', dueAt: T0, periodStart: min(-1440), periodEnd: T0 },
    });

    const [digest] = await deliveries.claimDue(T0, 20, ['DIGEST']);
    if (digest === undefined) throw new Error('no digest row was claimed');

    expect(await deliveries.content(digest)).toEqual({ userDisabled: false, notification: null });
  });
});

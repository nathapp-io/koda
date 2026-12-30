/**
 * operator-telegram US-007: a queued message of a connected user is sent once by the dispatcher, with
 * the chat id and the text of three lines, and the row ends SENT (AC-1, AC-2).
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/telegram/telegram-dispatch.integration.spec.ts
 */
import { randomUUID } from 'crypto';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { Test, TestingModule } from '@nestjs/testing';
import { AppFactory, NathApplication } from '@nathapp/nestjs-app';
import { AppModule } from '../../../src/app.module';
import { NotificationWriter } from '../../../src/notifications/notification-writer';
import type { NotificationDraft } from '../../../src/notifications/notification.types';
import { TelegramClient, TelegramError } from '../../../src/telegram/telegram-client';
import { TelegramConnections } from '../../../src/telegram/telegram-connections';
import { TelegramDispatcher } from '../../../src/telegram/telegram-dispatcher';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const BOT_TOKEN = '123456789:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ';
const WEB_URL = 'https://koda.example.test';
const CHAT_ID = '4242';

describeIntegration('telegram dispatch of queued notifications (PG) (operator-telegram US-007)', () => {
  let nest: TestingModule;
  let app: NathApplication;
  let prisma: PrismaClient;
  let writer: NotificationWriter;
  let dispatcher: TelegramDispatcher;
  let client: TelegramClient;
  const ids = { connected: '' };
  const previous = {
    TELEGRAM_BOT_TOKEN: process.env['TELEGRAM_BOT_TOKEN'],
    WEB_PUBLIC_URL: process.env['WEB_PUBLIC_URL'],
    FLEET_SWEEP_ENABLED: process.env['FLEET_SWEEP_ENABLED'],
  };

  /** A project-less FLEET_NEEDS_YOU draft: its category is on for Telegram by default. */
  const draft = (userId = ids.connected): NotificationDraft => ({
    userId,
    projectId: null,
    category: 'FLEET_NEEDS_YOU',
    kind: 'approval_requested',
    title: 'Needs you',
    body: 'Approve the pause',
    link: '/notifications',
    params: {},
    sourceType: 'fleet_approval',
    sourceId: `evt-${randomUUID()}`,
    actorId: null,
  });

  const deliver = (target: NotificationDraft) =>
    withTestActor({ type: 'SYSTEM', id: 'outbox' }, () => writer.deliver([target]));

  /** `tick` below its scheduled wrapper, so the dispatcher runs as the `telegram` system component. */
  const tick = (now: Date) => withTestActor({ type: 'SYSTEM', id: 'telegram' }, () => dispatcher.tick(now));

  beforeAll(async () => {
    process.env['TELEGRAM_BOT_TOKEN'] = BOT_TOKEN;
    process.env['WEB_PUBLIC_URL'] = WEB_URL;
    // No scheduled tick while the test drives its own: the timer would claim the same rows.
    process.env['FLEET_SWEEP_ENABLED'] = 'false';
    await resetDb();
    nest = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = AppFactory.useApp(nest.createNestApplication(new FastifyAdapter()));
    await app.init();
    prisma = fixtureDb(app);
    writer = app.get(NotificationWriter);
    dispatcher = app.get(TelegramDispatcher);
    client = app.get(TelegramClient);

    const user = await prisma.user.create({
      data: { email: `tg-${randomUUID()}@k.t`, name: 'Connected', passwordHash: 'x' },
    });
    ids.connected = user.id;
    await prisma.telegramLink.create({
      data: {
        userId: ids.connected,
        chatId: CHAT_ID,
        chatName: '@ann',
        timezone: 'Asia/Singapore',
        linkedAt: new Date(),
      },
    });
  });

  afterAll(async () => {
    await app?.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-1: one tick sends the queued notification once, as title, body and absolute link on three lines, and the row is SENT', async () => {
    const target = draft();
    await deliver(target);
    const note = await prisma.notification.findFirstOrThrow({ where: { sourceId: target.sourceId } });
    const row = await prisma.telegramDelivery.findFirstOrThrow({ where: { notificationId: note.id } });
    expect(row).toMatchObject({ status: 'PENDING', kind: 'NOTIFICATION', dueAt: note.createdAt });

    const send = vi.spyOn(client, 'sendMessage').mockResolvedValue(undefined);
    await tick(new Date(row.dueAt.getTime() + 1000));

    expect(send).toHaveBeenCalledTimes(1);
    const [chatId, text] = send.mock.calls[0];
    expect(chatId).toBe(CHAT_ID);
    expect(text).toBe(`Needs you\nApprove the pause\n${WEB_URL}/notifications`);
    expect(text.split('\n')).toHaveLength(3);
    expect(await prisma.telegramDelivery.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      status: 'SENT',
      sentAt: expect.any(Date),
    });
  });

  it('AC-2: a second tick does not call sendMessage again', async () => {
    const target = draft();
    await deliver(target);
    const note = await prisma.notification.findFirstOrThrow({ where: { sourceId: target.sourceId } });
    const row = await prisma.telegramDelivery.findFirstOrThrow({ where: { notificationId: note.id } });

    const send = vi.spyOn(client, 'sendMessage').mockResolvedValue(undefined);
    await tick(new Date(row.dueAt.getTime() + 1000));
    expect(send).toHaveBeenCalledTimes(1);

    await tick(new Date(row.dueAt.getTime() + 61_000));
    expect(send).toHaveBeenCalledTimes(1);
    expect((await prisma.telegramDelivery.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('SENT');
  });

  /** A user of its own with a chat of its own, so a block here never touches the shared link. */
  const connectedUser = async (chatId: string): Promise<{ userId: string; linkedAt: Date }> => {
    const user = await prisma.user.create({
      data: { email: `tg-${randomUUID()}@k.t`, name: 'Own chat', passwordHash: 'x' },
    });
    await prisma.telegramLink.create({
      data: {
        userId: user.id,
        chatId,
        chatName: `@${chatId}`,
        timezone: 'Asia/Singapore',
        linkedAt: new Date(),
      },
    });
    const link = await prisma.telegramLink.findUniqueOrThrow({ where: { userId: user.id } });
    return { userId: user.id, linkedAt: link.linkedAt };
  };

  it('B1: a refusal whose block cannot be written is stored durably, and the next tick blocks the chat and clears it', async () => {
    const { userId, linkedAt } = await connectedUser('5100');
    const target = draft(userId);
    await deliver(target);
    const note = await prisma.notification.findFirstOrThrow({ where: { sourceId: target.sourceId } });
    const row = await prisma.telegramDelivery.findFirstOrThrow({ where: { notificationId: note.id } });

    const send = vi
      .spyOn(client, 'sendMessage')
      .mockRejectedValue(new TelegramError({ kind: 'refused' }, 'sendMessage'));
    const connections = app.get(TelegramConnections);
    const block = vi.spyOn(connections, 'block').mockRejectedValueOnce(new Error('link write failed'));

    await tick(new Date(row.dueAt.getTime() + 1000));

    // The refusal names the connection that was refused, not just the chat.
    expect(block).toHaveBeenCalledWith(userId, '5100', expect.any(Date), linkedAt);
    expect(await prisma.telegramBlockObligation.findUnique({ where: { userId } })).toEqual(
      expect.objectContaining({ chatId: '5100', linkedAt }),
    );
    expect((await prisma.telegramDelivery.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('FAILED');

    // The next tick reads the obligation back, blocks the link and forgets the obligation.
    await tick(new Date(row.dueAt.getTime() + 6_000));

    expect((await prisma.telegramLink.findUniqueOrThrow({ where: { userId } })).blockedAt).toEqual(expect.any(Date));
    expect(await prisma.telegramBlockObligation.count({ where: { userId } })).toBe(0);
    // The message was never tried again: the block, not the send, was the obligation.
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('B12: a refusal of a connection the user has replaced blocks nothing and is cleared', async () => {
    const { userId, linkedAt } = await connectedUser('5200');
    // The user connected the same chat again: same chat id, a newer linkedAt, so the block owed for the
    // earlier connection is not this one's.
    await prisma.telegramBlockObligation.create({
      data: { userId, chatId: '5200', linkedAt: new Date(linkedAt.getTime() - 60_000) },
    });

    const target = draft(userId);
    await deliver(target);
    const note = await prisma.notification.findFirstOrThrow({ where: { sourceId: target.sourceId } });
    const row = await prisma.telegramDelivery.findFirstOrThrow({ where: { notificationId: note.id } });
    const send = vi.spyOn(client, 'sendMessage').mockResolvedValue(undefined);

    await tick(new Date(row.dueAt.getTime() + 1000));

    // The fresh connection was neither blocked nor held back.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('5200', expect.any(String));
    expect((await prisma.telegramLink.findUniqueOrThrow({ where: { userId } })).blockedAt).toBeNull();
    expect(await prisma.telegramBlockObligation.count({ where: { userId } })).toBe(0);
    expect((await prisma.telegramDelivery.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('SENT');
  });
});

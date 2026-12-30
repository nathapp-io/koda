/**
 * operator-telegram US-006: a notification written for a user with a chat queues one message, and one
 * whose category is off for Telegram queues nothing (AC-1, AC-2).
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/telegram/telegram-queue.integration.spec.ts
 */
import { randomUUID } from 'crypto';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { Test, TestingModule } from '@nestjs/testing';
import { AppFactory, NathApplication } from '@nathapp/nestjs-app';
import { AppModule } from '../../../src/app.module';
import { NotificationWriter } from '../../../src/notifications/notification-writer';
import type { NotificationDraft } from '../../../src/notifications/notification.types';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const BOT_TOKEN = '123456789:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ';
const WEB_URL = 'https://koda.example.test';

describeIntegration('telegram queue from notifications (PG) (operator-telegram US-006)', () => {
  let nest: TestingModule;
  let app: NathApplication;
  let prisma: PrismaClient;
  let writer: NotificationWriter;
  const ids = { connected: '' };
  const previous = {
    TELEGRAM_BOT_TOKEN: process.env['TELEGRAM_BOT_TOKEN'],
    WEB_PUBLIC_URL: process.env['WEB_PUBLIC_URL'],
  };

  /** A draft of one category for the connected user: the project-less shape needs no permission fixture. */
  const draft = (connected: boolean, over: Partial<NotificationDraft> = {}): NotificationDraft => ({
    userId: ids.connected,
    projectId: null,
    category: connected ? 'FLEET_NEEDS_YOU' : 'ASSIGNED',
    kind: connected ? 'approval_requested' : 'ticket_assigned',
    title: 'Needs you',
    body: null,
    link: '/notifications',
    params: {},
    sourceType: connected ? 'fleet_approval' : 'ticket_event',
    sourceId: `evt-${randomUUID()}`,
    actorId: null,
    ...over,
  });

  const deliver = (target: NotificationDraft) =>
    withTestActor({ type: 'SYSTEM', id: 'outbox' }, () => writer.deliver([target]));

  beforeAll(async () => {
    process.env['TELEGRAM_BOT_TOKEN'] = BOT_TOKEN;
    process.env['WEB_PUBLIC_URL'] = WEB_URL;
    await resetDb();
    nest = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = AppFactory.useApp(nest.createNestApplication(new FastifyAdapter()));
    await app.init();
    prisma = fixtureDb(app);
    writer = app.get(NotificationWriter);

    const unique = randomUUID();
    const user = await prisma.user.create({
      data: { email: `tg-${unique}@k.t`, name: 'Connected', passwordHash: 'x' },
    });
    ids.connected = user.id;
    await prisma.telegramLink.create({
      data: {
        userId: ids.connected,
        chatId: '4242',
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

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-1: deliver of a FLEET_NEEDS_YOU draft for a connected user leaves one PENDING TelegramDelivery row whose dueAt is the notification createdAt', async () => {
    const target = draft(true);
    await deliver(target);

    const note = await prisma.notification.findFirstOrThrow({ where: { sourceId: target.sourceId } });
    const rows = await prisma.telegramDelivery.findMany({ where: { notificationId: note.id } });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(
      expect.objectContaining({
        kind: 'NOTIFICATION',
        userId: ids.connected,
        status: 'PENDING',
        dueAt: note.createdAt,
      }),
    );
  });

  it('AC-2: deliver of an ASSIGNED draft for that user leaves no TelegramDelivery row', async () => {
    const target = draft(false);
    await deliver(target);

    const note = await prisma.notification.findFirstOrThrow({ where: { sourceId: target.sourceId } });
    expect(await prisma.telegramDelivery.count({ where: { notificationId: note.id } })).toBe(0);

    // Control: the same connected user's FLEET_NEEDS_YOU draft does queue, so the absence is the category's switch.
    const control = draft(true);
    await deliver(control);
    const controlNote = await prisma.notification.findFirstOrThrow({ where: { sourceId: control.sourceId } });
    expect(await prisma.telegramDelivery.count({ where: { notificationId: controlNote.id } })).toBe(1);
  });
});

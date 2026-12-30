/**
 * operator-telegram US-004: a connect code sent to the bot connects the chat (AC-1 .. AC-3).
 *
 * One boot with a bot token. The Bot API is never called: `botUsername`, `updates` and `sendMessage` of
 * the booted `TelegramClient` are spied, so the poller and the settings service run against PostgreSQL.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/telegram/telegram-link.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { TelegramLinkPoller } from '../../../src/telegram/telegram-link.poller';
import { TelegramClient, type TelegramUpdate } from '../../../src/telegram/telegram-client';
import { nextDigestAt } from '../../../src/telegram/next-digest-at';
import { PrismaTelegramLinkRepository } from '../../../src/telegram/prisma-telegram-link.repository';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { createMemberWithToken } from '../../helpers/user-fixtures';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';
import { canRunDbTests } from '../../helpers/test-environment';
import { createTestPrismaClient } from '../../helpers/test-prisma';
import { backendPid, waitForBlockedWrite } from '../../helpers/wait-for-blocked-write';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
// `beforeAll` resets the schema and boots the whole app; a run sharing the test database may wait
// a few seconds for the other run's lock on top of that.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const BOT_TOKEN = '123456789:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ';
const WEB_URL = 'https://koda.example.test';

interface LinkView {
  chatName: string;
  timezone: string;
  digestTime: string;
  digestNextAt: string | null;
}

interface SettingsBody {
  available: boolean;
  pendingUntil: string | null;
  link: LinkView | null;
}

interface LinkStartBody {
  url: string;
  command: string;
  expiresAt: string;
}

describeIntegration('telegram link poller (PG) (operator-telegram US-004)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let client: TelegramClient;
  let poller: TelegramLinkPoller;
  let updates: ReturnType<typeof vi.spyOn>;
  let sendMessage: ReturnType<typeof vi.spyOn>;
  const previous = {
    TELEGRAM_BOT_TOKEN: process.env['TELEGRAM_BOT_TOKEN'],
    WEB_PUBLIC_URL: process.env['WEB_PUBLIC_URL'],
  };

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const startLink = (token: string, timezone: string) =>
    request(server).post('/api/me/telegram/link').set(bearer(token)).send({ timezone }).expect(201);
  const linkOf = async (token: string): Promise<SettingsBody> =>
    data<SettingsBody>(await request(server).get('/api/me/telegram').set(bearer(token)).expect(200));

  /** Starts a connection and hands the poller an update with the code Telegram would have carried. */
  const startAndPoll = async (tag: string, timezone: string) => {
    const user = await createMemberWithToken(server, db, {
      email: `${tag}@telegram.test`,
      name: tag,
    });
    const answer = data<LinkStartBody>(await startLink(user.token, timezone));
    const code = answer.command.replace(/^\/start /, '');
    updates.mockResolvedValueOnce([
      {
        updateId: 1,
        chatId: '4242',
        chatType: 'private',
        chatName: '@ann',
        text: `/start ${code}`,
      } satisfies TelegramUpdate,
    ]);
    const now = new Date();
    await poller.poll(now);
    return { user, code, now };
  };

  beforeAll(async () => {
    process.env['TELEGRAM_BOT_TOKEN'] = BOT_TOKEN;
    process.env['WEB_PUBLIC_URL'] = WEB_URL;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    client = app.get(TelegramClient);
    poller = app.get(TelegramLinkPoller);
    vi.spyOn(client, 'botUsername').mockResolvedValue('koda_bot');
    updates = vi.spyOn(client, 'updates').mockResolvedValue([]);
    sendMessage = vi.spyOn(client, 'sendMessage').mockResolvedValue(undefined);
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
    updates.mockReset();
    updates.mockResolvedValue([]);
    sendMessage.mockReset();
    sendMessage.mockResolvedValue(undefined);
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-1: after POST /me/telegram/link and a poll with the /start code from a private chat, GET /me/telegram answers that chat name', async () => {
    const { user } = await startAndPoll('ac1', 'Asia/Singapore');

    const body = await linkOf(user.token);

    expect(body.link).not.toBeNull();
    expect(body.link?.chatName).toBe('@ann');
    expect(body.link).not.toHaveProperty('chatId');
    expect(sendMessage).toHaveBeenCalledWith('4242', 'This chat is connected to koda.');
  });

  it('AC-2: that poll leaves one audit entry with the key system.telegram.link and the summary connected', async () => {
    const { user } = await startAndPoll('ac2', 'Asia/Singapore');

    const rows = await db.auditEntry.findMany({
      where: { key: 'system.telegram.link', resourceId: user.id },
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(
      expect.objectContaining({
        key: 'system.telegram.link',
        resourceType: 'user',
        resourceId: user.id,
        summary: 'connected',
      }),
    );
  });

  it('AC-3: the new link digestNextAt is the next 08:00 in the time zone of the POST', async () => {
    const before = Date.now();
    const { user } = await startAndPoll('ac3', 'Asia/Singapore');
    const after = Date.now();

    const body = await linkOf(user.token);
    expect(body.link?.timezone).toBe('Asia/Singapore');
    expect(body.link?.digestTime).toBe('08:00');
    expect(body.link?.digestNextAt).not.toBeNull();

    const next = new Date(body.link?.digestNextAt as string);
    const local = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Singapore',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(next);
    expect(local).toBe('08:00');
    expect(next.getTime()).toBeGreaterThan(before);
    expect(next.getTime()).toBeLessThanOrEqual(after + 24 * 60 * 60 * 1000);
  });

  /** A code for `token` and the `/start` update Telegram would carry for it, armed for the next `poll`. */
  const armStartUpdate = async (token: string, timezone: string): Promise<void> => {
    const answer = data<LinkStartBody>(await startLink(token, timezone));
    const code = answer.command.replace(/^\/start /, '');
    updates.mockResolvedValueOnce([
      {
        updateId: 1,
        chatId: '4242',
        chatType: 'private',
        chatName: '@ann',
        text: `/start ${code}`,
      } satisfies TelegramUpdate,
    ]);
  };

  it('B2: a disconnect while a connect holds the taken code leaves neither the link nor the code', async () => {
    const user = await createMemberWithToken(server, db, {
      email: 'disconnect-race@telegram.test',
      name: 'Disconnect Race',
    });
    await armStartUpdate(user.token, 'Asia/Singapore');

    // The connect of the poller paused after `takeCode` deleted the code and before the first link is
    // written, inside its transaction: the state a disconnect raced against.
    const repo = app.get(PrismaTelegramLinkRepository, { strict: false });
    const write = repo.connect.bind(repo);
    let holdingPid = 0;
    let reached!: () => void;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const spy = vi.spyOn(repo, 'connect').mockImplementation(async (input) => {
      const tx = app.get<ITransactionManager>(TRANSACTION_MANAGER).getClient<PrismaClient>();
      holdingPid = await backendPid(tx);
      reached();
      await gate;
      await write(input);
    });
    let polling: Promise<void> | undefined;
    try {
      polling = poller.poll(new Date());
      await paused;
      const disconnect = request(server)
        .delete('/api/me/telegram')
        .set(bearer(user.token))
        .expect(204)
        .then(() => undefined);
      // The disconnect's code delete waits for the connect to commit; only then can its link delete
      // see the link the connect wrote.
      await waitForBlockedWrite(db, holdingPid, disconnect, 'the disconnect waiting on the taken code');
      release();
      await Promise.all([polling, disconnect]);
    } finally {
      release();
      spy.mockRestore();
      await polling?.catch(() => undefined);
    }

    expect(await db.telegramLink.findUnique({ where: { userId: user.id } })).toBeNull();
    expect(await db.telegramLinkCode.findUnique({ where: { userId: user.id } })).toBeNull();
  });

  it('B3: a settings change that commits while a connect holds the code is not lost by the connect', async () => {
    const user = await createMemberWithToken(server, db, {
      email: 'reconnect-patch@telegram.test',
      name: 'Reconnect Patch',
    });
    await db.telegramLink.create({
      data: {
        userId: user.id,
        chatId: '1',
        chatName: 'old chat',
        timezone: 'UTC',
        linkedAt: new Date('2027-03-01T10:00:00Z'),
        digestTime: '08:00',
        digestNextAt: new Date('2027-03-02T08:00:00Z'),
      },
    });
    await armStartUpdate(user.token, 'Asia/Singapore');

    // A PATCH that locked the link row and changed its time and zone, held open across the connect.
    const patchDb = createTestPrismaClient();
    let holdingPid = 0;
    let locked!: () => void;
    let release!: () => void;
    const holding = new Promise<void>((resolve) => { locked = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const patch = patchDb.$transaction(async (tx) => {
      await tx.$executeRaw`
        UPDATE "TelegramLink" SET "digestTime" = '09:30', "timezone" = 'Asia/Tokyo' WHERE "userId" = ${user.id}`;
      holdingPid = await backendPid(tx);
      locked();
      await gate;
    });
    const now = new Date();
    let polling: Promise<void> | undefined;
    try {
      await holding;
      polling = poller.poll(now);
      // The connect reads the link under its row lock, so it waits for the change to commit.
      await waitForBlockedWrite(db, holdingPid, polling, 'the connect waiting on the link row');
      release();
      await Promise.all([polling, patch]);
    } finally {
      release();
      await patch.catch(() => undefined);
      await patchDb.$disconnect();
      await polling?.catch(() => undefined);
    }

    const link = await db.telegramLink.findUniqueOrThrow({ where: { userId: user.id } });
    expect(link).toEqual(expect.objectContaining({
      chatId: '4242',
      digestTime: '09:30',
      timezone: 'Asia/Tokyo',
    }));
    // The next time is computed from the committed settings, not from the pair it read before them.
    expect(link.digestNextAt).toEqual(nextDigestAt('09:30', 'Asia/Tokyo', now));
  });
});

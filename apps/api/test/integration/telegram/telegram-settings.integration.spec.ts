/**
 * operator-telegram US-003: connecting and ending a Telegram chat through the API (AC-1 .. AC-13).
 *
 * Two boots: one with a bot token (the connect flow, AC-1's `available: true`) and one without
 * (AC-1's `available: false` and AC-7's 409). The Bot API is never called: `botUsername` of the
 * booted `TelegramClient` is spied, so the code path that reaches Telegram is the one under test.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/telegram/telegram-settings.integration.spec.ts
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { TelegramClient, TelegramError } from '../../../src/telegram/telegram-client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { createMemberWithToken } from '../../helpers/user-fixtures';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';
import { canRunDbTests } from '../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

/** A well-formed BotFather token: digits, a colon, then 30+ secret characters. */
const BOT_TOKEN = '123456789:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ';
const WEB_URL = 'https://koda.example.test';
const CODE_TTL_MS = 10 * 60_000;

const EN = JSON.parse(
  readFileSync(join(__dirname, '../../../src/i18n/en/telegram.json'), 'utf8'),
) as Record<string, unknown>;
const ZH = JSON.parse(
  readFileSync(join(__dirname, '../../../src/i18n/zh/telegram.json'), 'utf8'),
) as Record<string, unknown>;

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

interface LinkStartBody {
  url: string;
  command: string;
  expiresAt: string;
}

describeIntegration('telegram settings (PG) (operator-telegram US-003)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let client: TelegramClient;
  let botUsername: ReturnType<typeof vi.spyOn>;
  let agentKey = '';
  const previous = {
    TELEGRAM_BOT_TOKEN: process.env['TELEGRAM_BOT_TOKEN'],
    WEB_PUBLIC_URL: process.env['WEB_PUBLIC_URL'],
  };

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const settings = (token: string) => request(server).get('/api/me/telegram').set(bearer(token));
  const startLink = (token: string, timezone: unknown = 'Asia/Singapore') =>
    request(server).post('/api/me/telegram/link').set(bearer(token)).send({ timezone });
  const disconnect = (token: string) => request(server).delete('/api/me/telegram').set(bearer(token));

  /** A user of its own for one case, through the real login route. */
  const newUser = async (tag: string): Promise<{ id: string; token: string }> =>
    createMemberWithToken(server, db, { email: `${tag}@telegram.test`, name: tag });

  const linkOf = async (token: string): Promise<SettingsBody> =>
    data<SettingsBody>(await settings(token).expect(200));

  /** The code of an answer, read out of the `/start <code>` command Telegram would be sent. */
  const codeOf = (answer: LinkStartBody): string => answer.command.replace(/^\/start /, '');

  const codeRows = (userId: string) => db.telegramLinkCode.findMany({ where: { userId } });
  const auditRows = (userId: string) =>
    db.auditEntry.findMany({ where: { key: 'notification.telegram.update', resourceId: userId } });

  /** An unblocked chat already connected, as US-004 would have left it. */
  const connect = async (userId: string, chatId = '4242', chatName = '@ann'): Promise<void> => {
    await db.telegramLink.create({
      data: {
        userId,
        chatId,
        chatName,
        timezone: 'Asia/Singapore',
        linkedAt: new Date('2027-03-01T10:00:00Z'),
        digestNextAt: new Date('2027-03-02T00:00:00Z'),
      },
    });
  };

  beforeAll(async () => {
    process.env['TELEGRAM_BOT_TOKEN'] = BOT_TOKEN;
    process.env['WEB_PUBLIC_URL'] = WEB_URL;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    client = app.get(TelegramClient);
    botUsername = vi.spyOn(client, 'botUsername').mockResolvedValue('koda_bot');

    const root = await request(server)
      .post('/api/auth/register')
      .send({ email: 'root@telegram.test', name: 'Root', password: TEST_PASSWORD })
      .expect(201);
    const rootToken = data<{ accessToken: string }>(root).accessToken;
    const agent = await request(server)
      .post('/api/agents')
      .set(bearer(rootToken))
      .send({ name: 'Telegram Agent', slug: 'telegram-agent' })
      .expect(201);
    agentKey = data<{ apiKey: string }>(agent).apiKey;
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

  it('declares every refusal in both languages', () => {
    expect(EN['409']).toEqual(expect.any(String));
    expect(EN['503']).toEqual(expect.any(String));
    expect(EN['40003']).toEqual(expect.any(String));
    expect(EN['timezone']).toEqual(expect.objectContaining({ '-2': expect.any(String) }));
    for (const key of ['409', '503', '40003', 'timezone']) expect(ZH[key], `zh ${key}`).toBeDefined();
  });

  it('AC-1: GET /me/telegram for a user without a chat answers link null and pendingUntil null, available true', async () => {
    const ann = await newUser('ac1');

    const body = await linkOf(ann.token);

    expect(body).toEqual({ available: true, pendingUntil: null, link: null });
  });

  it('AC-2: POST /me/telegram/link answers 201 with the bot url, its command and an expiry 10 minutes later', async () => {
    const ann = await newUser('ac2');
    const before = Date.now();

    const res = await startLink(ann.token).expect(201);
    const answer = data<LinkStartBody>(res);
    const after = Date.now();

    const code = codeOf(answer);
    expect(answer.url).toBe(`https://t.me/koda_bot?start=${code}`);
    expect(answer.url.startsWith('https://t.me/koda_bot?start=')).toBe(true);
    expect(code).not.toBe('');
    const expiresAt = new Date(answer.expiresAt).getTime();
    expect(expiresAt).toBeGreaterThanOrEqual(before + CODE_TTL_MS);
    expect(expiresAt).toBeLessThanOrEqual(after + CODE_TTL_MS);
  });

  it('AC-3: TelegramLinkCode holds the SHA-256 of the code of the answer, and not the code', async () => {
    const ann = await newUser('ac3');

    const answer = data<LinkStartBody>(await startLink(ann.token).expect(201));
    const code = codeOf(answer);

    const [row] = await codeRows(ann.id);
    expect(row?.codeHash).toBe(createHash('sha256').update(code).digest('hex'));
    expect(row?.codeHash).not.toBe(code);
    expect(JSON.stringify(row)).not.toContain(code);
  });

  it('AC-4: GET /me/telegram after the call answers a pendingUntil 10 minutes after the call', async () => {
    const ann = await newUser('ac4');

    const answer = data<LinkStartBody>(await startLink(ann.token).expect(201));
    const body = await linkOf(ann.token);

    expect(body.link).toBeNull();
    expect(body.pendingUntil).toBe(answer.expiresAt);
  });

  it('AC-5: POST /me/telegram/link leaves one audit entry with the summary connect started, and no code', async () => {
    const ann = await newUser('ac5');

    const answer = data<LinkStartBody>(await startLink(ann.token).expect(201));

    const rows = await auditRows(ann.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({
      key: 'notification.telegram.update',
      resourceType: 'user',
      resourceId: ann.id,
      summary: 'connect started',
    }));
    expect(JSON.stringify(rows)).not.toContain(codeOf(answer));
  });

  it('AC-6: POST /me/telegram/link with the time zone Mars/Base answers 400', async () => {
    const ann = await newUser('ac6');

    const res = await startLink(ann.token, 'Mars/Base').expect(400);

    expect(res.body.ret).toBe(-2);
    // The refusal comes from `canonicalTimezone`, whose reason names the value that was refused.
    expect(res.body.message).toBe(
      (EN['timezone'] as Record<string, string>)['-2']?.replace('{reason}', 'unknown timezone "Mars/Base"'),
    );
    expect(await codeRows(ann.id)).toEqual([]);
  });

  it('AC-8: POST /me/telegram/link answers 503 when botUsername rejects, and stores no code', async () => {
    const ann = await newUser('ac8');
    botUsername.mockRejectedValueOnce(new TelegramError({ kind: 'unavailable' }, 'getMe'));

    const res = await startLink(ann.token).expect(503);

    expect(res.body.ret).toBe(503);
    expect(res.body.message).toBe(EN['503']);
    expect(await codeRows(ann.id)).toEqual([]);
    expect(await auditRows(ann.id)).toEqual([]);
  });

  it('AC-9: DELETE /me/telegram for a connected user answers 204 and GET then answers link null', async () => {
    const ann = await newUser('ac9');
    await connect(ann.id);
    expect((await linkOf(ann.token)).link).not.toBeNull();

    await disconnect(ann.token).expect(204);

    expect(await linkOf(ann.token)).toEqual({ available: true, pendingUntil: null, link: null });
    expect(await db.telegramLink.count({ where: { userId: ann.id } })).toBe(0);
  });

  it('DELETE /me/telegram records one audit entry with the summary disconnected', async () => {
    const ann = await newUser('ac9-audit');
    await connect(ann.id);

    await disconnect(ann.token).expect(204);

    const rows = await auditRows(ann.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({
      key: 'notification.telegram.update',
      resourceType: 'user',
      resourceId: ann.id,
      summary: 'disconnected',
    }));
  });

  it('AC-10: DELETE /me/telegram without a link and code answers 204 and leaves no audit entry', async () => {
    const ann = await newUser('ac10');

    await disconnect(ann.token).expect(204);

    expect(await auditRows(ann.id)).toEqual([]);
  });

  it('DELETE /me/telegram also forgets a waiting code', async () => {
    const ann = await newUser('ac10-code');
    await startLink(ann.token).expect(201);
    expect(await codeRows(ann.id)).toHaveLength(1);

    await disconnect(ann.token).expect(204);

    expect(await codeRows(ann.id)).toEqual([]);
    expect((await linkOf(ann.token)).pendingUntil).toBeNull();
  });

  it('AC-11: GET /me/telegram with an agent API key answers 403', async () => {
    const res = await request(server).get('/api/me/telegram').set(bearer(agentKey)).expect(403);

    expect(res.body.ret).toBe(40003);
    expect(res.body.message).toBe(EN['40003']);
  });

  it('AC-12: the answered link has no chatId, blocked is false for a connected user and true once blockedAt is set', async () => {
    const ann = await newUser('ac12');
    await connect(ann.id);

    const linked = await linkOf(ann.token);
    expect(linked.link).toEqual({
      chatName: '@ann',
      linkedAt: '2027-03-01T10:00:00.000Z',
      blocked: false,
      minimalText: false,
      digestEnabled: true,
      digestTime: '08:00',
      timezone: 'Asia/Singapore',
      digestNextAt: '2027-03-02T00:00:00.000Z',
    });
    expect(linked.link).not.toHaveProperty('chatId');

    await db.telegramLink.update({ where: { userId: ann.id }, data: { blockedAt: new Date() } });

    expect((await linkOf(ann.token)).link?.blocked).toBe(true);
  });

  it('AC-13: the sixth POST /me/telegram/link within a minute answers 429', async () => {
    const ann = await newUser('ac13');

    for (let call = 0; call < 5; call += 1) await startLink(ann.token).expect(201);

    const res = await startLink(ann.token).expect(429);
    expect(res.body.ret).toBe(429);
  });
});

describeIntegration('telegram settings without a token (PG) (operator-telegram US-003)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  const previous = {
    TELEGRAM_BOT_TOKEN: process.env['TELEGRAM_BOT_TOKEN'],
  };

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    delete process.env['TELEGRAM_BOT_TOKEN'];
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
  });

  afterAll(async () => {
    await app?.close();
    if (previous.TELEGRAM_BOT_TOKEN === undefined) delete process.env['TELEGRAM_BOT_TOKEN'];
    else process.env['TELEGRAM_BOT_TOKEN'] = previous.TELEGRAM_BOT_TOKEN;
  });

  beforeEach(() => {
    if (app) resetThrottle(app);
  });

  it('AC-1: GET /me/telegram answers available false without a configured token', async () => {
    const ann = await createMemberWithToken(server, db, { email: 'no-token@telegram.test', name: 'No Token' });

    const body = data<SettingsBody>(
      await request(server).get('/api/me/telegram').set(bearer(ann.token)).expect(200),
    );

    expect(body).toEqual({ available: false, pendingUntil: null, link: null });
  });

  it('AC-7: POST /me/telegram/link without a configured token answers 409', async () => {
    const ann = await createMemberWithToken(server, db, { email: 'no-token-post@telegram.test', name: 'No Token' });

    const res = await request(server)
      .post('/api/me/telegram/link')
      .set(bearer(ann.token))
      .send({ timezone: 'Asia/Singapore' })
      .expect(409);

    expect(res.body.ret).toBe(409);
    expect(res.body.message).toBe(EN['409']);
    expect(await db.telegramLinkCode.count({ where: { userId: ann.id } })).toBe(0);
  });
});

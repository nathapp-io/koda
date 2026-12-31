/**
 * US-002: `POST /heartbeats/ping` against a started application and real PostgreSQL.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/heartbeats/heartbeat-ping.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../../src/generated/prisma/client';
import { AUTH_CFG, type IAuthConfig } from '../../../../src/config/auth.config';
import { hashSecret } from '../../../../src/fleet/common/fleet-keys';
import { PrismaHeartbeatRepository } from '../../../../src/fleet/heartbeats/prisma-heartbeat.repository';
import { fixtureDb } from '../../../helpers/action-context';
import { apiSentence } from '../../../helpers/api-sentence';
import { bootHttpApp, resetThrottle } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const STORED_TOKEN = `kh_${'a'.repeat(64)}`;
const UNKNOWN_TOKEN = `kh_${'b'.repeat(64)}`;
const HEARTBEAT_NAME = 'nightly-backup';
const TOKEN_HEADER = 'X-Heartbeat-Token';

describeIntegration('POST /heartbeats/ping (PG) (US-002)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let secret: string;

  /** One ping; `exit` is left out of the address when absent, as a script without a code does. */
  const ping = (token?: string, exit?: string) => {
    const url = exit === undefined
      ? '/api/heartbeats/ping'
      : `/api/heartbeats/ping?exit=${encodeURIComponent(exit)}`;
    const req = request(server).post(url);
    return token === undefined ? req : req.set(TOKEN_HEADER, token);
  };

  const seedHeartbeat = async (token: string = STORED_TOKEN): Promise<void> => {
    await db.heartbeat.create({
      data: {
        name: HEARTBEAT_NAME,
        tokenHash: hashSecret(secret, token),
        intervalSec: 3600,
        graceSec: 300,
        expectedFrom: new Date('2027-03-01T00:00:00.000Z'),
      },
    });
  };

  const storedRow = () => db.heartbeat.findUniqueOrThrow({ where: { name: HEARTBEAT_NAME } });

  /** The 401 sentence of `fleet.json` (en), read per test so a missing key fails that test only. */
  const unauthorizedMessage = (): string => apiSentence('fleet', ['heartbeat', '40000']);

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    secret = app.get<IAuthConfig>(AUTH_CFG).apiKeySecret ?? '';
  }, 60_000);

  beforeEach(async () => {
    await db.heartbeat.deleteMany();
    // The throttler's hit counters live in memory for the whole process: a suite that pings more
    // often than 60 times a minute would otherwise get 429s that have nothing to do with its AC.
    resetThrottle(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('AC-2: a stored token and no exit answers 204 and stores a good ping', async () => {
    await seedHeartbeat();

    await ping(STORED_TOKEN).expect(204);

    const row = await storedRow();
    expect(row.lastPingOk).toBe(true);
    expect(row.lastPingAt).toBeInstanceOf(Date);
    expect(Date.now() - (row.lastPingAt?.getTime() ?? 0)).toBeLessThan(60_000);
  });

  it('AC-3: exit=1 with a stored token answers 204 and stores a failed ping', async () => {
    await seedHeartbeat();

    await ping(STORED_TOKEN, '1').expect(204);

    const row = await storedRow();
    expect(row.lastPingOk).toBe(false);
    expect(row.lastPingAt).toBeInstanceOf(Date);
  });

  it('AC-4: exit=0 with a stored token stores a good ping', async () => {
    await seedHeartbeat();

    await ping(STORED_TOKEN, '0').expect(204);

    expect((await storedRow()).lastPingOk).toBe(true);
  });

  it('AC-5: a ping without the header answers 401', async () => {
    await seedHeartbeat();

    const res = await ping().expect(401);

    expect(res.body.ret).toBe(40000);
    expect(res.body.message).toBe(unauthorizedMessage());
    expect((await storedRow()).lastPingAt).toBeNull();
  });

  it('AC-6: an unknown token answers 401 with the same body as no token at all', async () => {
    await seedHeartbeat();

    const missing = await ping().expect(401);
    const unknown = await ping(UNKNOWN_TOKEN).expect(401);

    expect(unknown.body).toEqual(missing.body);
    expect(unknown.body.message).toBe(unauthorizedMessage());
    expect((await storedRow()).lastPingAt).toBeNull();
  });

  it('AC-7: exit=abc with an unknown token answers 401, not 400', async () => {
    await seedHeartbeat();

    const res = await ping(UNKNOWN_TOKEN, 'abc').expect(401);

    expect(res.body.message).toBe(unauthorizedMessage());
  });

  it('AC-8: exit=abc with a stored token answers 400 and stores no ping', async () => {
    await seedHeartbeat();

    const res = await ping(STORED_TOKEN, 'abc').expect(400);

    expect(res.body.ret).toBe(-2);
    const row = await storedRow();
    expect(row.lastPingAt).toBeNull();
    expect(row.lastPingOk).toBeNull();
  });

  it('AC-9: exit=256 with a stored token answers 400', async () => {
    await seedHeartbeat();

    await ping(STORED_TOKEN, '256').expect(400);

    expect((await storedRow()).lastPingAt).toBeNull();
  });

  it('AC-10: a stored ping leaves no audit entry', async () => {
    await seedHeartbeat();
    const before = await db.auditEntry.count();

    await ping(STORED_TOKEN).expect(204);

    expect(await db.auditEntry.count()).toBe(before);
    expect(await db.auditEntry.count({ where: { resourceType: 'heartbeat' } })).toBe(0);
  });

  it('AC-11: a repository ping that rejects answers 500', async () => {
    await seedHeartbeat();
    const repo = app.get(PrismaHeartbeatRepository);
    const spy = vi.spyOn(repo, 'ping').mockRejectedValue(new Error('storage is down'));

    try {
      await ping(STORED_TOKEN).expect(500);
      // The spy's calls are cleared by `mockRestore`, so they are read before the restore.
      expect(spy).toHaveBeenCalledWith(expect.any(String), true, expect.any(Date));
    } finally {
      spy.mockRestore();
    }

    expect((await storedRow()).lastPingAt).toBeNull();
  });

  it('AC-12: the 61st ping within a minute from one address answers 429', async () => {
    await seedHeartbeat();

    for (let call = 0; call < 60; call += 1) await ping(STORED_TOKEN).expect(204);

    const res = await ping(STORED_TOKEN).expect(429);

    expect(res.body.ret).toBe(429);
  }, 60_000);
});

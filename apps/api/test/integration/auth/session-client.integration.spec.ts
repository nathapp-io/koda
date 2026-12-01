import { canRunDbTests } from '../../helpers/test-environment';
/**
 * auth-sessions US-001 — the client a session records, over real Postgres and the real HTTP surface.
 *
 * The three sign-in entry points (login, register, invite acceptance) each read the request's client and
 * the session row must carry it, so a user can be shown which device a session belongs to. The store is
 * asserted through the row it wrote, never through a mock: the point of the story is that the facts reach
 * the column.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/auth/session-client.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { AuthSessionService } from '../../../src/auth/sessions/auth-session.service';
import { sessionClientFrom } from '../../../src/auth/sessions/refresh-client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const TIMEOUT = 30_000;

interface SessionResponse {
  accessToken: string;
  refreshToken: string;
  user: { id: string; email: string };
}

interface InviteCreateResult {
  outcome: string;
  invite?: { id: string };
  invitePath?: string;
}

const claims = (token: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>;

const unique = (): string => `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

describeIntegration('session client recording (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let sessions: AuthSessionService;
  let rootToken: string;

  /** The session the pair just issued names, read back by the `sid` its refresh token carries. */
  const sessionOf = async (refreshToken: string) => {
    const sid = claims(refreshToken).sid;
    expect(typeof sid).toBe('string');
    return await prisma.authSession.findUniqueOrThrow({ where: { id: sid as string } });
  };

  const login = (email: string, userAgent?: string) => {
    const call = request(server).post('/api/auth/login');
    if (userAgent !== undefined) call.set('user-agent', userAgent);
    return call.send({ email, password: TEST_PASSWORD });
  };

  const register = (email: string, userAgent?: string) => {
    const call = request(server).post('/api/auth/register');
    if (userAgent !== undefined) call.set('user-agent', userAgent);
    return call.send({ email, name: 'Session Client', password: TEST_PASSWORD });
  };

  beforeAll(async () => {
    await resetDb();
    // Registration is open so AC-12 can reach the route; the first registration takes the Owner seat,
    // which is what lets the suite create the project AC-13 invites into.
    app = await bootHttpApp({ registrationEnabled: true });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    sessions = app.get(AuthSessionService, { strict: false });

    const root = await register('session-client-root@koda.test').expect(201);
    rootToken = data<SessionResponse>(root).accessToken;
    await request(server).post('/api/projects').set('Authorization', `Bearer ${rootToken}`)
      .send({ name: 'Session Client', slug: 'session-client', key: 'SES' }).expect(201);
  }, TIMEOUT);

  beforeEach(() => {
    // The throttler keeps hit counters in memory and the auth routes allow 5/min per app instance.
    resetThrottle(app);
  });

  afterAll(async () => {
    await app.close();
  }, TIMEOUT);

  it('AC-9: login stores the User-Agent the client presented', async () => {
    const email = `login-ua-${unique()}@koda.test`;
    await register(email).expect(201);
    resetThrottle(app);

    const body = data<SessionResponse>(await login(email, 'koda-session-test/1.0').expect(200));

    expect((await sessionOf(body.refreshToken)).userAgent).toBe('koda-session-test/1.0');
  });

  it('AC-10: login stores the address the client came from', async () => {
    const email = `login-ip-${unique()}@koda.test`;
    await register(email).expect(201);
    resetThrottle(app);

    const body = data<SessionResponse>(await login(email, 'koda-session-test/1.0').expect(200));

    expect((await sessionOf(body.refreshToken)).ip).not.toBeNull();
  });

  it('AC-11: a new session is last active when it was signed in', async () => {
    const email = `login-active-${unique()}@koda.test`;
    await register(email).expect(201);
    resetThrottle(app);

    const body = data<SessionResponse>(await login(email, 'koda-session-test/1.0').expect(200));
    const session = await sessionOf(body.refreshToken);

    expect(Math.abs(session.lastActiveAt.getTime() - session.createdAt.getTime())).toBeLessThanOrEqual(1_000);
  });

  it('AC-12: register stores the User-Agent the client presented', async () => {
    const body = data<SessionResponse>(
      await register(`register-ua-${unique()}@koda.test`, 'koda-register-test/1.0').expect(201),
    );

    expect((await sessionOf(body.refreshToken)).userAgent).toBe('koda-register-test/1.0');
  });

  it('AC-13: accepting an invite stores the User-Agent of the new session', async () => {
    const email = `invite-ua-${unique()}@koda.test`;
    const created = data<InviteCreateResult>(
      await request(server).post('/api/projects/session-client/invites')
        .set('Authorization', `Bearer ${rootToken}`)
        .send({ email, roleKey: 'developer' })
        .expect(201),
    );
    const token = (created.invitePath ?? '').split('/').pop() ?? '';
    expect(token).not.toBe('');

    const body = data<SessionResponse>(
      await request(server).post(`/api/invites/${token}/accept`)
        .set('user-agent', 'koda-invite-test/1.0')
        .send({ name: 'Invited', password: TEST_PASSWORD })
        .expect(201),
    );

    const session = await sessionOf(body.refreshToken);
    expect(session.userId).toBe(body.user.id);
    expect(session.userAgent).toBe('koda-invite-test/1.0');
  });

  it('AC-14: a sign-in with no User-Agent and no resolvable address stores nulls', async () => {
    // The client facts of a request that presents neither: no header and no socket peer to fall back to.
    const client = sessionClientFrom({ headers: {} });
    expect(client).toEqual({ userAgent: null, ip: null });

    const user = await prisma.user.create({
      data: { email: `null-client-${unique()}@koda.test`, name: 'Null Client', passwordHash: 'hash' },
    });
    const sessionId = `null-client-session-${unique()}`;

    await withTestActor({ type: 'USER', id: user.id }, () => sessions.start({
      userId: user.id,
      sessionId,
      tokenId: `${sessionId}-token`,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      client,
    }));

    const session = await prisma.authSession.findUniqueOrThrow({ where: { id: sessionId } });
    expect({ userAgent: session.userAgent, ip: session.ip }).toEqual({ userAgent: null, ip: null });
  });
});

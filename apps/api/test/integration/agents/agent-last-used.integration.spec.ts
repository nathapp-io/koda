import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaAuthRepository } from '../../../src/auth/prisma-auth.repository';
import { migrationStatements } from '../../helpers/migration-schema';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { createTestPrismaClient } from '../../helpers/test-prisma';
import { canRunDbTests } from '../../helpers/test-environment';

/**
 * US-001 — `Agent.lastUsedAt` and the paused-key refusal.
 *
 * The repository predicates run against real Postgres (a conditional write is only correct if the
 * database agrees), and the pause/resume pair runs through the HTTP guard, because the whole point of
 * the story is that a paused key is refused *before* a principal exists.
 *
 * The nax sandbox withholds host Postgres; the suite skips there and runs on the host with
 * `KODA_DB_TESTS=1` (`bun run test:scoped test/integration/agents/agent-last-used.integration.spec.ts`).
 */
const describeIntegration = canRunDbTests() ? describe : describe.skip;

/** The English text both locales must answer for a refused paused key (API i18n `auth.agentPaused`). */
const PAUSED_MESSAGE = 'This agent account is paused; an admin can resume it';

interface AgentCredentials {
  apiKey: string;
  agent: { id: string; slug: string };
}
interface AgentProfile {
  slug: string;
  status: string;
}

describeIntegration('agent last used (US-001, PG)', () => {
  let app: NathApplication;
  let raw: PrismaClient;
  let auth: PrismaAuthRepository;
  let ownerToken: string;
  let serial = 0;

  /** A fixed clock for the interval predicates: nothing here depends on wall-clock drift. */
  const now = new Date('2027-01-13T10:00:00.000Z');
  const secondsBefore = (seconds: number) => new Date(now.getTime() - seconds * 1000);

  const newSlug = () => `last-used-${++serial}`;
  const makeAgent = (data: { lastUsedAt?: Date | null; deletedAt?: Date | null } = {}) => {
    const slug = newSlug();
    return raw.agent.create({ data: { name: slug, slug, apiKeyHash: `hash-${slug}`, ...data } });
  };
  const lastUsedAtOf = async (id: string): Promise<Date | null> =>
    (await raw.agent.findUniqueOrThrow({ where: { id }, select: { lastUsedAt: true } })).lastUsedAt;

  const server = () => app.getHttpServer();
  const authHeader = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    raw = createTestPrismaClient();
    const prisma = { client: raw } as unknown as PrismaService<PrismaClient>;
    auth = new PrismaAuthRepository(prisma, { run: <T>(fn: () => Promise<T>) => fn() } as never);
    // The first registered user holds the owner binding, so it may create and update agents.
    ownerToken = data<{ accessToken: string }>(
      await request(server())
        .post('/api/auth/register')
        .send({ email: 'last-used-owner@koda.test', name: 'Owner', password: TEST_PASSWORD })
        .expect(201),
    ).accessToken;
  }, 60_000);

  beforeEach(() => resetThrottle(app));
  afterAll(async () => {
    await raw?.$disconnect();
    await app?.close();
  });

  it('AC-1: an agent created without lastUsedAt reads back null', async () => {
    const agent = await makeAgent();

    expect(agent.lastUsedAt).toBeNull();
    expect(await lastUsedAtOf(agent.id)).toBeNull();
  });

  it('US-001: the committed migration adds the nullable column', () => {
    // Comments are stripped by the helper, so this is the statement a deploy actually runs: no default
    // and no NOT NULL — null is the "never signed in" value the guard reads.
    expect(migrationStatements('20270113090000_agent_last_used_at')).toEqual([
      'ALTER TABLE "Agent" ADD COLUMN "lastUsedAt" TIMESTAMP(3)',
    ]);
  });

  it('AC-3: touchAgentLastUsed sets a null last use to now', async () => {
    const agent = await makeAgent({ lastUsedAt: null });

    await auth.touchAgentLastUsed(agent.id, now);

    expect(await lastUsedAtOf(agent.id)).toEqual(now);
  });

  it('AC-4: touchAgentLastUsed leaves a 30 second old last use alone', async () => {
    const agent = await makeAgent({ lastUsedAt: secondsBefore(30) });

    await auth.touchAgentLastUsed(agent.id, now);

    expect(await lastUsedAtOf(agent.id)).toEqual(secondsBefore(30));
  });

  it('AC-5: touchAgentLastUsed moves a 61 second old last use to now', async () => {
    const agent = await makeAgent({ lastUsedAt: secondsBefore(61) });

    await auth.touchAgentLastUsed(agent.id, now);

    expect(await lastUsedAtOf(agent.id)).toEqual(now);
  });

  it('AC-6: touchAgentLastUsed leaves a soft-deleted agent alone', async () => {
    // Stale by more than the interval, so only the `deletedAt` predicate can keep it from moving.
    const agent = await makeAgent({ lastUsedAt: secondsBefore(600), deletedAt: new Date('2027-01-12T00:00:00.000Z') });

    await auth.touchAgentLastUsed(agent.id, now);

    expect(await lastUsedAtOf(agent.id)).toEqual(secondsBefore(600));
  });

  it('AC-14: a key paused through PATCH /agents/:slug answers 403 auth.agentPaused', async () => {
    const created = data<AgentCredentials>(
      await request(server()).post('/api/agents').set(authHeader(ownerToken))
        .send({ name: `http-paused-${++serial}`, slug: newSlug() }).expect(201),
    );

    await request(server()).patch(`/api/agents/${created.agent.slug}`).set(authHeader(ownerToken))
      .send({ status: 'PAUSED' }).expect(200);

    const refused = await request(server()).get('/api/agents/me').set(authHeader(created.apiKey)).expect(403);

    expect(refused.body.ret).toBe(403);
    expect(refused.body.message).toBe(PAUSED_MESSAGE);
    // No principal was built, so nothing was written either.
    expect(await lastUsedAtOf(created.agent.id)).toBeNull();
  });

  it('AC-15: resuming the agent lets the same key answer 200 again', async () => {
    const created = data<AgentCredentials>(
      await request(server()).post('/api/agents').set(authHeader(ownerToken))
        .send({ name: `http-resumed-${++serial}`, slug: newSlug() }).expect(201),
    );
    await request(server()).patch(`/api/agents/${created.agent.slug}`).set(authHeader(ownerToken))
      .send({ status: 'PAUSED' }).expect(200);
    await request(server()).get('/api/agents/me').set(authHeader(created.apiKey)).expect(403);

    await request(server()).patch(`/api/agents/${created.agent.slug}`).set(authHeader(ownerToken))
      .send({ status: 'ACTIVE' }).expect(200);

    const profile = await request(server()).get('/api/agents/me').set(authHeader(created.apiKey)).expect(200);

    expect(data<AgentProfile>(profile).slug).toBe(created.agent.slug);
    // The resumed request is a use: it recorded the timestamp the paused ones never wrote.
    expect(await lastUsedAtOf(created.agent.id)).toEqual(expect.any(Date));
  });
});

import { randomUUID } from 'crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { AppFactory, NathApplication } from '@nathapp/nestjs-app';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { AppModule } from '../../../src/app.module';
import { PasskeyStoreModule } from '../../../src/auth/passkeys/passkey-store.module';
import { PasskeyStore } from '../../../src/auth/passkeys/passkey.store';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { fixtureDb, asTestActor } from '../../helpers/action-context';

const describeDb = canRunDbTests() ? describe : describe.skip;
describeDb('passkey store on PostgreSQL', () => {
  let nest: TestingModule; let app: NathApplication; let db: PrismaClient; let store: PasskeyStore;
  let userId: string;
  const now = new Date('2030-01-01T00:00:00Z');
  const reg = (sessionId = 's1') => ({ kind: 'registration' as const, userId, sessionId });
  beforeAll(async () => {
    await resetDb();
    nest = await Test.createTestingModule({ imports: [AppModule, PasskeyStoreModule] }).compile();
    app = AppFactory.useApp(nest.createNestApplication(new FastifyAdapter()));
    await app.init(); db = fixtureDb(app);
    store = asTestActor(app.get(PasskeyStore), { type: 'SYSTEM', id: 'seed' });
  });
  afterAll(async () => { await app?.close(); });
  beforeEach(async () => {
    userId = (await db.user.create({ data: { email: `${randomUUID()}@k.t`, passwordHash: 'x' } })).id;
    await grantBaseline(db, { type: 'USER', id: userId });
  });

  it('AC-10: issueChallenge deletes expired challenges', async () => {
    const old = await db.passkeyChallenge.create({ data: { kind: 'signIn', challenge: 'old', expiresAt: new Date(now.getTime() - 1) } });
    await store.issueChallenge({ kind: 'signIn' }, 'new', now);
    expect(await db.passkeyChallenge.findUnique({ where: { id: old.id } })).toBeNull();
  });
  it('AC-11: issueChallenge expires 5 minutes after now', async () => {
    const out = await store.issueChallenge({ kind: 'signIn' }, 'c', now);
    expect(out.expiresAt).toEqual(new Date(now.getTime() + 5 * 60_000));
    expect((await db.passkeyChallenge.findUniqueOrThrow({ where: { id: out.id } })).expiresAt).toEqual(out.expiresAt);
  });
  it('AC-12: concurrent consume answers the value once and null once', async () => {
    const { id } = await store.issueChallenge({ kind: 'signIn' }, 'value-12', now);
    const results = await Promise.all([
      store.consumeChallenge(id, { kind: 'signIn' }, now),
      store.consumeChallenge(id, { kind: 'signIn' }, now),
    ]);
    expect(results.filter((r) => r === 'value-12')).toHaveLength(1);
    expect(results.filter((r) => r === null)).toHaveLength(1);
  });
  it('AC-13: consume answers null for an expired challenge', async () => {
    const { id } = await store.issueChallenge({ kind: 'signIn' }, 'c', now);
    const later = new Date(now.getTime() + 5 * 60_000 + 1);
    expect(await store.consumeChallenge(id, { kind: 'signIn' }, later)).toBeNull();
  });
  it('AC-14: a signIn owner cannot consume a registration challenge', async () => {
    const { id } = await store.issueChallenge(reg(), 'c', now);
    expect(await store.consumeChallenge(id, { kind: 'signIn' }, now)).toBeNull();
  });
  it('AC-15: another sessionId cannot consume a registration challenge', async () => {
    const { id } = await store.issueChallenge(reg('s1'), 'c', now);
    expect(await store.consumeChallenge(id, reg('s2'), now)).toBeNull();
    expect(await store.consumeChallenge(id, reg('s1'), now)).toBe('c');
  });
});

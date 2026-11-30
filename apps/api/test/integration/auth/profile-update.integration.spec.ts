import { randomUUID, createHmac } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { AUTH_CFG } from '../../../src/config/auth.config';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';

const describeDb = canRunDbTests() ? describe : describe.skip;
type Pair = { accessToken: string; refreshToken: string };

describeDb('profile update (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let userId: string;
  let email: string;
  let pair: Pair;

  const login = async (): Promise<Pair> =>
    data<Pair>(await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200));
  const update = (body: unknown) =>
    request(server).patch('/api/auth/me').set('Authorization', `Bearer ${pair.accessToken}`).send(body);
  const storedUser = () => db.user.findUniqueOrThrow({ where: { id: userId } });
  const profileAudit = () => db.auditEntry.findMany({ where: { key: 'auth.me.update', resourceId: userId } });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
  }, 30_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(async () => {
    resetThrottle(app);
    email = `${randomUUID()}@example.test`;
    const user = await db.user.create({ data: { email, name: 'Profile User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
    userId = user.id;
    await grantBaseline(db, { type: 'USER', id: userId });
    pair = await login();
  });

  it('AC-1: PATCH returns the trimmed display name in the response envelope', async () => {
    const response = await update({ name: '  Ann Lee  ' }).expect(200);
    expect(response.body.data.name).toBe('Ann Lee');
  });

  it('AC-2: PATCH persists the trimmed display name', async () => {
    await update({ name: '  Ann Lee  ' }).expect(200);
    expect((await storedUser()).name).toBe('Ann Lee');
  });

  it('AC-3: GET /auth/me returns the updated display name', async () => {
    await update({ name: '  Ann Lee  ' }).expect(200);
    const response = await request(server).get('/api/auth/me').set('Authorization', `Bearer ${pair.accessToken}`).expect(200);
    expect(response.body.data.name).toBe('Ann Lee');
  });

  it('AC-4/5: whitespace-only names are rejected and leave the stored name unchanged', async () => {
    const before = (await storedUser()).name;
    const response = await update({ name: '   ' }).expect(400);
    expect(response.body.errors).toHaveProperty('name');
    expect((await storedUser()).name).toBe(before);
    expect(await profileAudit()).toHaveLength(0);
  });

  it('AC-6: a 101-character name is rejected with a field validation error', async () => {
    const response = await update({ name: 'x'.repeat(101) }).expect(400);
    expect(response.body.errors).toHaveProperty('name');
  });

  it('AC-14: a name over 100 characters after trimming leaves stored data unchanged', async () => {
    const before = (await storedUser()).name;
    const response = await update({ name: `  ${'x'.repeat(101)}  ` }).expect(400);
    expect(response.body.errors).toHaveProperty('name');
    expect((await storedUser()).name).toBe(before);
    expect(await profileAudit()).toHaveLength(0);
  });

  it('AC-7: a 100-character name is accepted', async () => {
    const name = 'x'.repeat(100);
    await update({ name }).expect(200);
    expect((await storedUser()).name).toBe(name);
  });

  it('AC-8: surrounding spaces are trimmed from a 100-character name', async () => {
    const name = 'x'.repeat(100);
    await update({ name: `  ${name}  ` }).expect(200);
    expect((await storedUser()).name).toBe(name);
  });

  it('AC-9: a missing name is rejected with a field validation error', async () => {
    const response = await update({}).expect(400);
    expect(response.body.errors).toHaveProperty('name');
    expect(await profileAudit()).toHaveLength(0);
  });

  it('AC-10: a non-string name is rejected with a field validation error', async () => {
    const response = await update({ name: 42 }).expect(400);
    expect(response.body.errors).toHaveProperty('name');
    expect(await profileAudit()).toHaveLength(0);
  });

  it('AC-11: extra profile fields are ignored and cannot change account data', async () => {
    const before = await storedUser();
    await update({ name: 'Ann', email: 'other@koda.test', disabled: true, passwordHash: 'x' }).expect(200);
    expect(await storedUser()).toMatchObject({ email: before.email, disabled: before.disabled, passwordHash: before.passwordHash, name: 'Ann' });
  });

  it('AC-12: a successful update records exactly one audit entry for the caller', async () => {
    await update({ name: 'Ann' }).expect(200);
    expect(await profileAudit()).toMatchObject([{ key: 'auth.me.update', resourceType: 'user', resourceId: userId, projectId: null }]);
    expect(await profileAudit()).toHaveLength(1);
  });

  it('US-002 AC-1: refuses unauthenticated profile updates', async () => {
    await request(server).patch('/api/auth/me').send({ name: 'Ann' }).expect(401);
  });

  it('US-002 AC-2/3/9: refuses an HMAC-authenticated agent without changing users or auditing', async () => {
    const before = await db.user.findMany({ select: { id: true, name: true } });
    const auditCount = await db.auditEntry.count({ where: { key: 'auth.me.update' } });
    const rawKey = `agent-${randomUUID()}`;
    const config = app.get<{ apiKeySecret: string }>(AUTH_CFG);
    const agent = await db.agent.create({ data: {
      name: 'Profile agent', slug: randomUUID(), status: 'ACTIVE',
      apiKeyHash: createHmac('sha256', config.apiKeySecret).update(rawKey).digest('hex'),
    } });
    await grantBaseline(db, { type: 'AGENT', id: agent.id });
    await request(server).patch('/api/auth/me').set('Authorization', `Bearer ${rawKey}`).send({ name: 'Agent edit' }).expect(401);
    expect(await db.user.findMany({ select: { id: true, name: true } })).toEqual(before);
    expect(await db.auditEntry.count({ where: { key: 'auth.me.update' } })).toBe(auditCount);
  });

  it('US-002 AC-4/5: refuses a disabled user before first token use without changing its name', async () => {
    const before = (await storedUser()).name;
    await db.user.update({ where: { id: userId }, data: { disabled: true } });
    await update({ name: 'Disabled edit' }).expect(401);
    expect((await storedUser()).name).toBe(before);
  });

  it('US-002 AC-6: a user can change only their own name', async () => {
    const otherEmail = `${randomUUID()}@example.test`;
    const other = await db.user.create({ data: { email: otherEmail, name: 'User B', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
    await grantBaseline(db, { type: 'USER', id: other.id });
    await update({ name: 'Ann' }).expect(200);
    expect((await db.user.findUniqueOrThrow({ where: { id: other.id } })).name).toBe('User B');
  });

  it('US-002 AC-7: a role-less user is allowed by the implicit permission', async () => {
    const rolelessEmail = `${randomUUID()}@example.test`;
    const roleless = await db.user.create({ data: { email: rolelessEmail, name: 'Roleless', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
    const rolelessPair = data<Pair>(await request(server).post('/api/auth/login').send({ email: rolelessEmail, password: TEST_PASSWORD }).expect(200));
    await request(server).patch('/api/auth/me').set('Authorization', `Bearer ${rolelessPair.accessToken}`).send({ name: 'Roleless changed' }).expect(200);
    expect((await db.user.findUniqueOrThrow({ where: { id: roleless.id } })).name).toBe('Roleless changed');
  });

  it('US-002 AC-8: validation refusals leave no profile audit entry', async () => {
    await update({ name: '   ' }).expect(400);
    expect(await profileAudit()).toHaveLength(0);
  });
});

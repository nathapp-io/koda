import { createHmac, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { grantKeys, seedWaitPolicy } from '../../../src/approvals/test-helpers/approval-fixtures';
import { AUTH_CFG } from '../../../src/config/auth.config';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { MembershipService } from '../../../src/permissions/membership.service';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

const describeDb = canRunDbTests() ? describe : describe.skip;
interface Account { id: string; email: string; token: string }
interface AdminUser { id: string; passkeyCount: number }

describeDb('admin remove passkeys (PG/HTTP)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let admin: Account;
  let target: Account;
  let previousUrl: string | undefined;

  const auth = (account: Account) => ({ Authorization: `Bearer ${account.token}` });
  const remove = (id = target.id, actor = admin) =>
    request(server).post(`/api/admin/users/${id}/remove-passkeys`).set(auth(actor)).send({});
  const addKeys = (userId: string, count: number) => db.passkey.createMany({
    data: Array.from({ length: count }, (_, i) => ({
      userId, credentialId: randomUUID(), publicKey: `pk-${i}`, name: `Key ${i}`,
    })),
  });
  const keys = (id = target.id) => db.passkey.count({ where: { userId: id } });
  const account = async (role?: 'admin' | 'owner'): Promise<Account> => {
    const email = `${randomUUID()}@passkeys.test`;
    const user = await db.user.create({ data: { email, name: 'Passkey User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
    await grantBaseline(db, { type: 'USER', id: user.id });
    if (role) await grantRole(db, { type: 'USER', id: user.id }, role, null);
    resetThrottle(app);
    const pair = data<{ accessToken: string }>(await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200));
    return { id: user.id, email, token: pair.accessToken };
  };

  beforeAll(async () => {
    await resetDb();
    previousUrl = process.env.WEB_PUBLIC_URL;
    delete process.env.WEB_PUBLIC_URL;
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    if (previousUrl === undefined) delete process.env.WEB_PUBLIC_URL;
    else process.env.WEB_PUBLIC_URL = previousUrl;
  });
  beforeEach(async () => {
    resetThrottle(app);
    await db.approvalPolicy.deleteMany();
    admin = await account('admin');
    target = await account();
    await addKeys(target.id, 2);
    await db.passkeyChallenge.create({
      data: { kind: 'registration', challenge: 'c', userId: target.id, sessionId: randomUUID(), expiresAt: new Date(Date.now() + 60_000) },
    });
    await app.get(MembershipService).invalidatePermissions();
  });

  const waitingAgent = async (): Promise<Account> => {
    const token = `agent-${randomUUID()}`;
    const config = app.get<{ apiKeySecret: string }>(AUTH_CFG);
    const agent = await db.agent.create({ data: { name: 'Passkey agent', slug: randomUUID(), status: 'ACTIVE', apiKeyHash: createHmac('sha256', config.apiKeySecret).update(token).digest('hex') } });
    await grantBaseline(db, { type: 'AGENT', id: agent.id });
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['user.update'], null);
    await app.get(MembershipService).invalidatePermissions();
    await seedWaitPolicy(db, 'user.update', null);
    return { id: agent.id, email: '', token };
  };

  it('AC-1: a global admin deletes the user\'s passkeys', async () => {
    expect(await keys()).toBe(2);
    await remove().expect(200);
    expect(await keys()).toBe(0);
  });
  it('AC-2: the earlier access token answers 401 on /auth/me', async () => {
    await request(server).get('/api/auth/me').set(auth(target)).expect(200);
    await remove().expect(200);
    await request(server).get('/api/auth/me').set(auth(target)).expect(401);
  });
  it('AC-3: session rows carry revokedReason passkeys-removed', async () => {
    await remove().expect(200);
    const sessions = await db.authSession.findMany({ where: { userId: target.id }, take: 10 });
    expect(sessions.length).toBeGreaterThan(0);
    for (const session of sessions) expect(session.revokedReason).toBe('passkeys-removed');
  });
  it('AC-4: open registration challenges are deleted', async () => {
    expect(await db.passkeyChallenge.count({ where: { userId: target.id } })).toBe(1);
    await remove().expect(200);
    expect(await db.passkeyChallenge.count({ where: { userId: target.id } })).toBe(0);
  });
  it('AC-5: removing on the caller\'s own id answers 403 users.self', async () => {
    await addKeys(admin.id, 1);
    const response = await remove(admin.id).expect(403);
    expect(response.body.message).toBe('You cannot demote or disable your own account');
    expect(await keys(admin.id)).toBe(1);
  });
  it('AC-6: a non-owner admin cannot remove an owner\'s passkeys', async () => {
    const owner = await account('owner');
    await addKeys(owner.id, 1);
    await app.get(MembershipService).invalidatePermissions();
    const response = await remove(owner.id).expect(403);
    expect(response.body.message).toBe('Only an Owner can disable an Owner');
    expect(await keys(owner.id)).toBe(1);
  });
  it('AC-7: an unknown id answers 404', async () => {
    await remove(randomUUID()).expect(404);
  });
  it('AC-8: a user without passkeys answers 409 users.noPasskeys', async () => {
    const plain = await account();
    const response = await remove(plain.id).expect(409);
    expect(response.body.message).toBe('This user has no passkeys');
  });
  it('AC-9: one audit entry user.update with summary passkeys removed', async () => {
    await remove().expect(200);
    const entries = await db.auditEntry.findMany({ where: { key: 'user.update', resourceId: target.id }, take: 10 });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ resourceType: 'user', summary: 'passkeys removed', actorId: admin.id });
  });
  it('AC-10: an agent whose user.update policy is human answers 202', async () => {
    const response = await remove(target.id, await waitingAgent()).expect(202);
    expect(data(response)).toMatchObject({ permissionKey: 'user.update', projectId: null });
  });
  it('AC-11: while the request is pending the passkeys stay', async () => {
    await remove(target.id, await waitingAgent()).expect(202);
    expect(await keys()).toBe(2);
  });
  it('AC-12: approving the held request deletes the passkeys', async () => {
    const pending = data<{ id: string }>(await remove(target.id, await waitingAgent()).expect(202));
    await request(server).post(`/api/approvals/${pending.id}/decisions`).set(auth(admin)).send({ decision: 'approve' }).expect(200);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe('executed');
    expect(await keys()).toBe(0);
  });
  it('AC-13: GET /admin/users shows passkeyCount 2', async () => {
    const response = await request(server).get(`/api/admin/users?email=${encodeURIComponent(target.email)}`).set(auth(admin)).expect(200);
    expect(data<{ records: AdminUser[] }>(response).records[0].passkeyCount).toBe(2);
  });
  it('AC-14: without user.update the removal answers 403', async () => {
    const member = await account();
    await remove(target.id, member).expect(403);
    expect(await keys()).toBe(2);
  });
  it('AC-15: with WEB_PUBLIC_URL unset the removal answers 200 with passkeyCount 0', async () => {
    expect(process.env.WEB_PUBLIC_URL).toBeUndefined();
    expect(data<AdminUser>(await remove().expect(200)).passkeyCount).toBe(0);
  });
});

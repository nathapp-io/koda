import { createHmac, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { authenticator } from 'otplib';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { grantKeys, seedWaitPolicy } from '../../../src/approvals/test-helpers/approval-fixtures';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { generateRecoveryCodes, hashRecoveryCode } from '@nathapp/nestjs-auth-2fa';
import { TwoFactorService } from '../../../src/auth/two-factor/two-factor.service';
import { AUTH_CFG } from '../../../src/config/auth.config';
import { AuditRecorder } from '../../../src/audit/audit-recorder.service';
import { AuthSessionService } from '../../../src/auth/sessions/auth-session.service';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { MembershipService } from '../../../src/permissions/membership.service';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { backendPid, waitForBlockedWrite } from '../../helpers/wait-for-blocked-write';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

const describeDb = canRunDbTests() ? describe : describe.skip;
const MASTER_KEY = '0123456789abcdef'.repeat(4);
interface Account { id: string; email: string; token: string }
interface AdminUser { id: string; email: string; name: string | null; disabled: boolean; createdAt: string; updatedAt: string; twoFactorEnabled: boolean; passkeyCount: number }

describeDb('admin two-factor reset (PG/HTTP)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let admin: Account;
  let target: Account;
  let secret: string;

  const auth = (account: Account) => ({ Authorization: `Bearer ${account.token}` });
  const reset = (id = target.id, actor = admin) => request(server).post(`/api/admin/users/${id}/2fa/reset`).set(auth(actor)).send({});
  const factor = (id = target.id) => db.userTwoFactor.findUnique({ where: { userId: id } });
  const enrol = async (id: string) => {
    const value = authenticator.generateSecret();
    await db.userTwoFactor.create({ data: { userId: id, secretEncrypted: encryptToken(value, MASTER_KEY), enabledAt: new Date() } });
    await db.twoFactorRecoveryCode.createMany({ data: generateRecoveryCodes().map(code => ({ userId: id, codeHash: hashRecoveryCode(code) })) });
    return value;
  };
  const account = async (role?: 'admin' | 'owner'): Promise<Account> => {
    const email = `${randomUUID()}@reset.test`;
    const user = await db.user.create({ data: { email, name: 'Reset User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) } });
    await grantBaseline(db, { type: 'USER', id: user.id });
    if (role) await grantRole(db, { type: 'USER', id: user.id }, role, null);
    resetThrottle(app);
    const pair = data<{ accessToken: string }>(await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200));
    return { id: user.id, email, token: pair.accessToken };
  };
  beforeAll(async () => {
    await resetDb();
    const previous = process.env.TWO_FACTOR_ENCRYPTION_KEY;
    process.env.TWO_FACTOR_ENCRYPTION_KEY = MASTER_KEY;
    try { app = await bootHttpApp({ registrationEnabled: false }); }
    finally {
      if (previous === undefined) delete process.env.TWO_FACTOR_ENCRYPTION_KEY;
      else process.env.TWO_FACTOR_ENCRYPTION_KEY = previous;
    }
    server = app.getHttpServer();
    db = fixtureDb(app);
  }, 60_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(async () => {
    resetThrottle(app);
    await db.approvalPolicy.deleteMany();
    // Enforcement belongs to the cases that stage a sign-in enrollment; keep every other case on the
    // password-only path (and a password sign-in must not answer an enrollment challenge by surprise).
    await db.instanceSecuritySetting.deleteMany();
    admin = await account('admin');
    target = await account();
    secret = await enrol(target.id);
    await app.get(MembershipService).invalidatePermissions();
  });

  /**
   * A fresh account without 2FA whose password sign-in answers an enrollment challenge, with the pending
   * setup already answered — the state `POST /auth/login/2fa/enroll` completes (branch fix B4).
   */
  const startSignInEnrollment = async (): Promise<{ id: string; challengeToken: string; secret: string }> => {
    await db.instanceSecuritySetting.upsert({
      where: { id: 'default' },
      create: { id: 'default', requireTwoFactor: true },
      update: { requireTwoFactor: true },
    });
    const email = `${randomUUID()}@reset.test`;
    const user = await db.user.create({
      data: { email, name: 'Enrolling User', passwordHash: await bcrypt.hash(TEST_PASSWORD, 4) },
    });
    await grantBaseline(db, { type: 'USER', id: user.id });
    resetThrottle(app);
    const challenge = data<{ challengeToken: string; enrollmentRequired: boolean }>(
      await request(server).post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(200),
    );
    expect(challenge.enrollmentRequired).toBe(true);
    const setup = data<{ secret: string }>(
      await request(server).post('/api/auth/login/2fa/setup').send({ challengeToken: challenge.challengeToken }).expect(200),
    );
    return { id: user.id, challengeToken: challenge.challengeToken, secret: setup.secret };
  };
  const enrollAtSignIn = (enrolling: { challengeToken: string; secret: string }) =>
    request(server).post('/api/auth/login/2fa/enroll')
      .send({ challengeToken: enrolling.challengeToken, '2fa': authenticator.generate(enrolling.secret) });
  const me = (token: string) => request(server).get('/api/auth/me').set({ Authorization: `Bearer ${token}` });

  it('AC-1: global admin resets an enabled user and receives twoFactorEnabled false', async () => {
    expect(data<AdminUser>(await reset().expect(200))).toMatchObject({ id: target.id, twoFactorEnabled: false });
  });
  it('AC-2: reset deletes the factor and all recovery codes', async () => {
    expect(await factor()).not.toBeNull();
    expect(await db.twoFactorRecoveryCode.count({ where: { userId: target.id } })).toBe(10);
    await reset().expect(200);
    expect(await factor()).toBeNull();
    expect(await db.twoFactorRecoveryCode.count({ where: { userId: target.id } })).toBe(0);
  });
  it('AC-3: a warmed target access token works before reset and fails immediately after', async () => {
    await request(server).get('/api/auth/me').set(auth(target)).expect(200);
    await reset().expect(200);
    await request(server).get('/api/auth/me').set(auth(target)).expect(401);
  });
  it('AC-4: every target session is revoked with two-factor-reset', async () => {
    // A second session minted before enrollment, independent of the target access token above.
    await db.authSession.create({ data: { id: randomUUID(), userId: target.id, expiresAt: new Date(Date.now() + 60_000) } });
    await reset().expect(200);
    const sessions = await db.authSession.findMany({ where: { userId: target.id }, take: 10 });
    expect(sessions).toHaveLength(2);
    for (const session of sessions) expect(session).toMatchObject({ revokedReason: 'two-factor-reset', revokedAt: expect.any(Date) });
  });
  it('AC-5: reset writes exactly one user.update audit entry', async () => {
    await reset().expect(200);
    const entries = await db.auditEntry.findMany({ where: { key: 'user.update', resourceId: target.id }, take: 10 });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ key: 'user.update', resourceId: target.id, resourceType: 'user', projectId: null, summary: 'two-factor reset', actorId: admin.id });
  });
  it('AC-6: self-reset is forbidden and preserves the factor', async () => {
    await enrol(admin.id);
    await reset(admin.id).expect(403);
    expect(await factor(admin.id)).not.toBeNull();
  });
  it('AC-7: no enabled factor answers 409 with the translated message', async () => {
    const plain = await account();
    const response = await reset(plain.id).expect(409);
    expect(response.body.message).toBe('This user has no two-factor authentication');
  });
  it('AC-8: an unknown user answers the users 404, not a missing route', async () => {
    const response = await reset(randomUUID()).expect(404);
    expect(response.body.message).toBe('User not found');
  });
  it('AC-9: a non-owner global admin cannot reset an owner', async () => {
    const owner = await account('owner');
    await enrol(owner.id);
    await app.get(MembershipService).invalidatePermissions();
    await reset(owner.id).expect(403);
    expect(await factor(owner.id)).not.toBeNull();
  });
  it('AC-10: a caller without user.update cannot reset another user', async () => {
    const member = await account();
    await reset(target.id, member).expect(403);
    expect(await factor()).not.toBeNull();
  });
  const waitingAgent = async (): Promise<Account> => {
    const token = `agent-${randomUUID()}`;
    const config = app.get<{ apiKeySecret: string }>(AUTH_CFG);
    const agent = await db.agent.create({ data: { name: 'Reset agent', slug: randomUUID(), status: 'ACTIVE', apiKeyHash: createHmac('sha256', config.apiKeySecret).update(token).digest('hex') } });
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['user.update'], null);
    await app.get(MembershipService).invalidatePermissions();
    await seedWaitPolicy(db, 'user.update', null);
    return { id: agent.id, email: '', token };
  };
  it('AC-11: a global wait policy answers 202 and preserves factor, sessions and audit', async () => {
    // Humans satisfy approval policies; an authorized agent exercises the real wait path.
    const response = await reset(target.id, await waitingAgent()).expect(202);
    expect(data(response)).toMatchObject({ permissionKey: 'user.update', projectId: null });
    expect(await factor()).not.toBeNull();
    expect(await db.authSession.count({ where: { userId: target.id, revokedAt: { not: null } } })).toBe(0);
    expect(await db.auditEntry.count({ where: { key: 'user.update', resourceId: target.id } })).toBe(0);
  });
  it('approval execution resets, attributes the requester and evicts warmed session activity after commit', async () => {
    const agent = await waitingAgent();
    await request(server).get('/api/auth/me').set(auth(target)).expect(200);
    const pending = data<{ id: string }>(await reset(target.id, agent).expect(202));
    await request(server).post(`/api/approvals/${pending.id}/decisions`).set(auth(admin)).send({ decision: 'approve' }).expect(200);
    const row = await db.approvalRequest.findUniqueOrThrow({ where: { id: pending.id } });
    expect(row).toMatchObject({ status: 'executed', result: expect.objectContaining({ id: target.id, twoFactorEnabled: false }) });
    expect(await factor()).toBeNull();
    await request(server).get('/api/auth/me').set(auth(target)).expect(401);
    expect(await db.auditEntry.findFirst({ where: { key: 'user.update', resourceId: target.id } })).toMatchObject({ actorType: 'AGENT', actorId: agent.id, summary: 'two-factor reset' });
  });
  it('deferred execution rechecks owner protection after request creation', async () => {
    const pending = data<{ id: string }>(await reset(target.id, await waitingAgent()).expect(202));
    await grantRole(db, { type: 'USER', id: target.id }, 'owner', null);
    await app.get(MembershipService).invalidatePermissions();
    await request(server).post(`/api/approvals/${pending.id}/decisions`).set(auth(admin)).send({ decision: 'approve' }).expect(200);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe('failed');
    expect(await factor()).not.toBeNull();
    expect(await db.authSession.count({ where: { userId: target.id, revokedAt: { not: null } } })).toBe(0);
  });
  it('audit failure rolls back factor, recovery codes, challenges and session revocation together', async () => {
    const challenge = data<{ challengeToken: string }>(await request(server).post('/api/auth/login').send({ email: target.email, password: TEST_PASSWORD }).expect(200));
    expect(challenge.challengeToken).toEqual(expect.any(String));
    await request(server).get('/api/auth/me').set(auth(target)).expect(200);
    const spy = vi.spyOn(app.get(AuditRecorder), 'record').mockRejectedValueOnce(new Error('audit unavailable'));
    try { await reset().expect(500); }
    finally { spy.mockRestore(); }
    expect(await factor()).not.toBeNull();
    expect(await db.twoFactorRecoveryCode.count({ where: { userId: target.id } })).toBe(10);
    expect(await db.twoFactorChallenge.count({ where: { userId: target.id, consumedAt: null } })).toBe(1);
    expect(await db.authSession.count({ where: { userId: target.id, revokedAt: { not: null } } })).toBe(0);
    expect(await db.auditEntry.count({ where: { key: 'user.update', resourceId: target.id } })).toBe(0);
    await request(server).get('/api/auth/me').set(auth(target)).expect(200);
  });
  it('pending enrollment is not enabled for either listing or reset', async () => {
    const pending = await account();
    await db.userTwoFactor.create({ data: { userId: pending.id, secretEncrypted: encryptToken(secret, MASTER_KEY) } });
    await reset(pending.id).expect(409);
    expect((await factor(pending.id))?.enabledAt).toBeNull();
    const response = await request(server).get(`/api/admin/users?email=${encodeURIComponent(pending.email)}`).set(auth(admin)).expect(200);
    expect(data<{ records: AdminUser[] }>(response).records[0].twoFactorEnabled).toBe(false);
  });
  it('create and update also map enabled state without exposing factor material', async () => {
    const email = `${randomUUID()}@reset.test`;
    const created = data<AdminUser>(await request(server).post('/api/admin/users').set(auth(admin)).send({ email, name: 'Created', password: TEST_PASSWORD }).expect(201));
    expect(created.twoFactorEnabled).toBe(false);
    const updated = data<AdminUser>(await request(server).patch(`/api/admin/users/${target.id}`).set(auth(admin)).send({ disabled: false }).expect(200));
    expect(updated).toMatchObject({ id: target.id, twoFactorEnabled: true });
    expect(Object.keys(updated).sort()).toEqual(['id', 'email', 'name', 'disabled', 'createdAt', 'updatedAt', 'twoFactorEnabled', 'passkeyCount'].sort());
  });
  it('AC-12: user list maps enabled and absent factors', async () => {
    const response = await request(server).get('/api/admin/users?size=100').set(auth(admin)).expect(200);
    const records = data<{ records: AdminUser[] }>(response).records;
    expect(records.find(user => user.id === target.id)?.twoFactorEnabled).toBe(true);
    expect(records.find(user => user.id === admin.id)?.twoFactorEnabled).toBe(false);
  });
  it('AC-13: a pre-reset public sign-in challenge cannot complete after reset', async () => {
    const challenge = data<{ challengeToken: string }>(await request(server).post('/api/auth/login').send({ email: target.email, password: TEST_PASSWORD }).expect(200));
    expect(challenge.challengeToken).toEqual(expect.any(String));
    await reset().expect(200);
    const response = await request(server).post('/api/auth/login/2fa').send({ challengeToken: challenge.challengeToken, '2fa': authenticator.generate(secret) }).expect(401);
    expect(response.body.message).toBe('Your sign-in step has expired; sign in again');
    expect(response.body).not.toHaveProperty('data.accessToken');
    expect(await db.twoFactorChallenge.count({ where: { userId: target.id, consumedAt: null } })).toBe(0);
  });
  it('AC-14: adding enabled state preserves all six existing admin fields exactly', async () => {
    const stored = await db.user.findUniqueOrThrow({ where: { id: target.id } });
    const response = await request(server).get(`/api/admin/users?email=${encodeURIComponent(target.email)}`).set(auth(admin)).expect(200);
    expect(data<{ records: AdminUser[] }>(response).records).toEqual([{
      id: stored.id, email: stored.email, name: stored.name, disabled: stored.disabled,
      createdAt: stored.createdAt.toISOString(), updatedAt: stored.updatedAt.toISOString(), twoFactorEnabled: true, passkeyCount: 0,
    }]);
  });

  /**
   * Branch fix B4: the enrollment at sign-in activates a factor and opens a session, so it has to be
   * serialized with the reset that clears exactly that factor and revokes exactly those sessions. Both
   * commit orders are pinned here, plus the race that could order them either way.
   */
  it('B4: a reset that commits before the enrollment refuses and lets the sign-in complete', async () => {
    const enrolling = await startSignInEnrollment();

    // The account has a pending enrollment, not an enabled factor, so the reset clears nothing: 409, and
    // the enrollment that follows is the one that commits.
    await reset(enrolling.id).expect(409);
    expect((await factor(enrolling.id))?.enabledAt ?? null).toBeNull();

    const enrolled = data<{ accessToken: string }>(await enrollAtSignIn(enrolling).expect(200));
    await me(enrolled.accessToken).expect(200);
    expect((await factor(enrolling.id))?.enabledAt).toBeInstanceOf(Date);
  });

  it('B4: a reset that commits after the enrollment ends the session it issued and clears the factor', async () => {
    const enrolling = await startSignInEnrollment();
    const enrolled = data<{ accessToken: string }>(await enrollAtSignIn(enrolling).expect(200));
    await me(enrolled.accessToken).expect(200);

    await reset(enrolling.id).expect(200);

    expect(await factor(enrolling.id)).toBeNull();
    expect(await db.twoFactorRecoveryCode.count({ where: { userId: enrolling.id } })).toBe(0);
    await me(enrolled.accessToken).expect(401);
  });

  it('B4: a session that cannot be written leaves the enrollment unactivated', async () => {
    const enrolling = await startSignInEnrollment();
    const spy = vi.spyOn(app.get(AuthSessionService, { strict: false }), 'start')
      .mockRejectedValueOnce(new Error('session store unavailable'));

    try {
      await enrollAtSignIn(enrolling).expect(500);
    }
    finally {
      spy.mockRestore();
    }

    // The factor and its recovery codes commit with the session, never before it (branch fix B4): a failed
    // sign-in must not leave the account enrolled with codes nobody received.
    expect((await factor(enrolling.id))?.enabledAt ?? null).toBeNull();
    expect(await db.twoFactorRecoveryCode.count({ where: { userId: enrolling.id } })).toBe(0);
    expect(await db.authSession.count({ where: { userId: enrolling.id } })).toBe(0);
  });

  it('B4: an enrollment racing a reset never leaves a live session without a factor', async () => {
    const enrolling = await startSignInEnrollment();

    // One request, two transactions: whichever takes the user row lock first decides the order, and both
    // orders must end in the same place — no live session on an account whose factor is gone.
    const [enrollment, resetResponse] = await Promise.all([enrollAtSignIn(enrolling), reset(enrolling.id)]);

    expect([200, 401]).toContain(enrollment.status);
    expect([200, 409]).toContain(resetResponse.status);
    if (resetResponse.status === 200) {
      // The reset ran second; it must have seen the session the enrollment committed, not a snapshot
      // taken before it.
      expect(enrollment.status).toBe(200);
      expect(await factor(enrolling.id)).toBeNull();
      await me(data<{ accessToken: string }>(enrollment).accessToken).expect(401);
    }
    else {
      // The reset ran first and found nothing enabled; the enrollment is what commits afterwards.
      expect(enrollment.status).toBe(200);
      expect((await factor(enrolling.id))?.enabledAt).toBeInstanceOf(Date);
      await me(data<{ accessToken: string }>(enrollment).accessToken).expect(200);
    }
  });

  /**
   * Branch fix B5: a user regenerating their recovery codes while an admin resets the same account.
   *
   * The two only avoid each other if they take the same two locks in the same order. A reset holds the
   * account row (`User ... FOR UPDATE`) and then clears the factor; a regeneration's recovery-code insert
   * needs a key-share lock on that same account row. The gate below holds the reset where it has the
   * account row and has not touched the factor yet — the interleaving that deadlocks the pair when the
   * regeneration takes the factor row first — and pins that the regeneration waits there instead, then
   * refuses because the factor is gone.
   */
  it('B5: a regeneration racing a reset takes the account row first and refuses instead of deadlocking', async () => {
    const twoFactor = app.get(TwoFactorService, { strict: false });
    const announcement: { open?: () => void } = {};
    const opened = new Promise<void>((resolve) => { announcement.open = resolve; });
    const release: { lift?: () => void } = {};
    const gate = new Promise<void>((resolve) => { release.lift = resolve; });
    const isEnabled = twoFactor.isEnabled.bind(twoFactor);
    let holdingPid!: number;
    // The reset reads the factor's state between its account-row lock and its clear, so opening the gate
    // there puts it exactly in the window the fix has to survive.
    const spy = vi.spyOn(twoFactor, 'isEnabled').mockImplementationOnce(async (id: string) => {
      holdingPid = await backendPid(db);
      announcement.open?.();
      await gate;
      return await isEnabled(id);
    });

    try {
      const resetting = (async () => await reset())();
      await opened;
      const regenerating = withTestActor(
        { type: 'USER', id: target.id },
        () => twoFactor.regenerateRecoveryCodes(target.id),
      );
      // Wait for the regeneration to reach a lock rather than sleeping: under the fix it waits for the
      // account row the reset holds, and without the fix it waits inside its recovery-code insert after
      // taking the factor row — which is the deadlock this case pins.
      await waitForBlockedWrite(db, holdingPid, regenerating, 'the regeneration');
      release.lift?.();

      expect((await resetting).status).toBe(200);
      await expect(regenerating).rejects.toMatchObject({ httpStatus: 409 });
      // The reset is what committed: no factor and no codes are left, and the refused replacement wrote none.
      expect(await factor()).toBeNull();
      expect(await db.twoFactorRecoveryCode.count({ where: { userId: target.id } })).toBe(0);
    }
    finally {
      release.lift?.();
      spy.mockRestore();
    }
  });
});

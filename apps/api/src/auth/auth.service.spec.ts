import { AuditRecorder } from '../audit/audit-recorder.service';
import type { Mock } from 'vitest';
import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { JwtStrategyProvider, JwtRefreshStrategyProvider } from '@nathapp/nestjs-auth';
import { CacheManager } from '@nathapp/nestjs-cache';
import { AuthService } from './auth.service';
import { TwoFactorService } from './two-factor/two-factor.service';
import { AuthSessionService } from './sessions/auth-session.service';
import { PasswordResetTokenStore } from './password-reset/password-reset-token.store';
import type { TwoFactorChallenge } from '@nathapp/nestjs-auth-2fa';
import { PrismaTwoFactorChallengeStore, passwordFingerprint } from './two-factor/two-factor-challenge.store';
import { InstanceSecurityService } from './two-factor/instance-security.service';
import { TWO_FACTOR_CFG } from '../config/two-factor.config';
import { PrismaAuthRepository } from './prisma-auth.repository';
import { ConfigService } from '@nestjs/config';
import { AppException, AuthException, ForbiddenAppException, NotFoundAppException } from '@nathapp/nestjs-common';
import { Prisma } from '../generated/prisma/client';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { AUTH_CFG } from '../config/auth.config';
import { MembershipService } from '../permissions/membership.service';
import { ConflictAppException } from '../common/exceptions/conflict-app.exception';
import type { IPrincipal } from './types';
// Default (not `import * as`): the interop namespace object has
// non-configurable properties, which would make vi.spyOn(bcrypt, 'hash') throw.
import bcrypt from 'bcrypt';

describe('AuthService', () => {
  let service: AuthService;
  let authRepo: PrismaAuthRepository;
  let moduleRef: TestingModule;

  it('US-002 AC-10: refuses a disabled profile without writing or auditing', async () => {
    mockAuthRepository.findUserById.mockResolvedValue({ ...mockUser, disabled: true });
    await expect(service.updateProfile(
      { actorType: 'user', id: mockUser.id, role: 'MEMBER', email: mockUser.email, name: mockUser.name, blacklisted: false, revoked: false, authorities: [] },
      { name: 'New Name' },
    )).rejects.toBeInstanceOf(AuthException);
    expect(mockAuthRepository.updateUserName).not.toHaveBeenCalled();
    expect(mockAuditRecorder.audited).not.toHaveBeenCalled();
  });

  it('US-002 AC-11: updates a sessionless user profile', async () => {
    const updated = { ...mockUser, name: 'New Name' };
    mockAuthRepository.updateUserName.mockResolvedValue(updated);
    const result = await service.updateProfile(
      { actorType: 'user', id: mockUser.id, role: 'MEMBER', email: mockUser.email, name: mockUser.name, blacklisted: false, revoked: false, authorities: [] },
      { name: 'New Name' },
    );
    expect(mockAuthRepository.updateUserName).toHaveBeenCalledWith(mockUser.id, 'New Name');
    expect(result.name).toBe('New Name');
  });

  it('AC-9: refuses a legacy user without a session before writes', async () => {
    const principal = { actorType: 'user' as const, id: 'u1', role: 'MEMBER' as const, email: 'u@example.test', name: 'U', blacklisted: false, revoked: false, authorities: [] };
    await expect(service.changePassword(principal, { currentPassword: 'old', newPassword: 'Newpass1!' })).rejects.toBeInstanceOf(AuthException);
    expect(mockAuthRepository.updatePasswordHash).not.toHaveBeenCalled();
    expect(mockAuthSessions.revokeAllForUser).not.toHaveBeenCalled();
  });

  const mockAuditRecorder = {
    record: vi.fn(),
    audited: vi.fn(async <T>(fn: () => Promise<T>, _entriesOf?: (result: T) => unknown) => fn()),
  };

  const mockUser = {
    id: 'user-123',
    email: 'test@example.com',
    name: 'Test User',
    passwordHash: 'hashed-password',
    tokenVersion: 0,
    disabled: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockAuthRepository = {
    findAnyUser: vi.fn(),
    createUser: vi.fn(),
    findAnyUserAndCreate: vi.fn(),
    findUserByEmail: vi.fn(),
    findUserById: vi.fn(),
    bumpTokenVersion: vi.fn(),
    updatePasswordHash: vi.fn(),
    updateUserName: vi.fn(),
    lockUser: vi.fn(),
  };

  const mockConfigService = {
    get: vi.fn(),
  };

  const mockAuthConfig = {
    registrationEnabled: false,
    ownerEmail: undefined as string | undefined,
  };

  const mockMembership = {
    isGlobalAdmin: vi.fn(),
    bindOwnerIfFirst: vi.fn(),
    bindBaseline: vi.fn(),
    // B3/B4: the registration transaction is handed to MembershipService, which flushes its deferred
    // cache invalidations when the callback resolves.
    afterCommit: vi.fn((fn: () => Promise<unknown>) => fn()),
  };

  const mockTxManager = {
    run: vi.fn((fn: () => Promise<unknown>) => fn()),
    getClient: vi.fn(),
    isInTransaction: vi.fn(() => false),
  };

  const mockJwtStrategyProvider = {
    signAsync: vi.fn(),
  };

  const mockJwtRefreshStrategyProvider = {
    signAsync: vi.fn(),
  };

  const mockCacheManager = {
    invalidate: vi.fn(),
  };

  const mockAuthSessions = {
    start: vi.fn(),
    rotate: vi.fn(),
    revoke: vi.fn(),
    isActive: vi.fn(),
    revokeAllForUser: vi.fn(),
  };

  /** auth-passwords US-003: `changePassword` invalidates outstanding reset links in its audited work. */
  const mockPasswordResetTokens = {
    discardUnusedFor: vi.fn(),
  };

  /** account-2fa: `completeTwoFactorLogin` spends the claimed challenge before it issues anything. */
  const mockTwoFactorChallenges = {
    issue: vi.fn(),
    claimAttempt: vi.fn(),
    consume: vi.fn(),
    lockEnabledFactor: vi.fn(),
  };

  /** account-2fa: the sign-in branch asks whether the account has a factor; enrollment turns one on. */
  const mockTwoFactorService = {
    isEnabled: vi.fn(async () => false),
    enable: vi.fn(),
    setup: vi.fn(),
  };

  /** auth-passwords US-005: the client facts every refresh presents. */
  const REFRESH_CLIENT = { uaHash: 'ua-hash-1', ip: '198.51.100.9' };

  /**
   * auth-sessions US-001: the client every sign-in presents, recorded on the session row. The cases that
   * do not assert the client pass it unchanged, so a sign-in still names its device.
   */
  const SESSION_CLIENT = { userAgent: 'koda-spec/1.0', ip: '192.0.2.1' };

  beforeEach(async () => {
    mockAuditRecorder.record.mockReset();
    mockAuditRecorder.audited.mockReset().mockImplementation(async <T>(fn: () => Promise<T>) => fn());
    // Drop queued once-values and per-test implementations so test order cannot matter.
    Object.values(mockAuthRepository).forEach((m) => m.mockReset());
    mockConfigService.get.mockReset();
    mockJwtStrategyProvider.signAsync.mockReset();
    mockJwtRefreshStrategyProvider.signAsync.mockReset();
    mockCacheManager.invalidate.mockReset();
    mockAuthSessions.start.mockReset().mockResolvedValue(true);
    mockAuthSessions.rotate.mockReset();
    mockAuthSessions.revoke.mockReset();
    mockAuthSessions.isActive.mockReset();
    mockAuthSessions.revokeAllForUser.mockReset();
    mockPasswordResetTokens.discardUnusedFor.mockReset();
    Object.values(mockTwoFactorChallenges).forEach((m) => m.mockReset());
    mockTwoFactorChallenges.lockEnabledFactor.mockResolvedValue(true);
    mockTwoFactorService.enable.mockReset();
    mockTwoFactorService.setup.mockReset();
    Object.values(mockMembership).forEach((m) => m.mockReset());

    const module: TestingModule = moduleRef = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: TwoFactorService, useValue: mockTwoFactorService },
        // account-2fa US-008: `login` asks the instance policy whether a second factor is required.
        { provide: InstanceSecurityService, useValue: { requireTwoFactor: vi.fn(async () => false) } },
        // The master key the enrollment branch reads; unset keeps these cases on the session path.
        { provide: TWO_FACTOR_CFG, useValue: { encryptionKey: undefined } },
        { provide: AuditRecorder, useValue: mockAuditRecorder },
        { provide: PrismaAuthRepository, useValue: mockAuthRepository },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: AUTH_CFG, useValue: mockAuthConfig },
        { provide: MembershipService, useValue: mockMembership },
        { provide: TRANSACTION_MANAGER, useValue: mockTxManager },
        { provide: JwtStrategyProvider, useValue: mockJwtStrategyProvider },
        { provide: JwtRefreshStrategyProvider, useValue: mockJwtRefreshStrategyProvider },
        { provide: CacheManager, useValue: mockCacheManager },
        { provide: AuthSessionService, useValue: mockAuthSessions },
        { provide: PasswordResetTokenStore, useValue: mockPasswordResetTokens },
        { provide: PrismaTwoFactorChallengeStore, useValue: mockTwoFactorChallenges },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    authRepo = module.get<PrismaAuthRepository>(PrismaAuthRepository);

    // Default mock values
    mockJwtStrategyProvider.signAsync.mockResolvedValue('mock-token');
    mockJwtRefreshStrategyProvider.signAsync.mockResolvedValue(
      `e30.${Buffer.from(JSON.stringify({ exp: 2_000_000_000 })).toString('base64url')}.signature`,
    );
    mockMembership.isGlobalAdmin.mockResolvedValue(false);
    mockAuthRepository.findUserById.mockResolvedValue(mockUser);
    mockAuthRepository.findAnyUser.mockResolvedValue(null);
    mockAuthRepository.findAnyUserAndCreate.mockImplementation(async (data) => ({ user: { ...mockUser, ...data }, firstUser: true }));
    mockMembership.bindOwnerIfFirst.mockResolvedValue(undefined);
    mockMembership.bindBaseline.mockResolvedValue(undefined);
    mockAuthConfig.registrationEnabled = false;
    mockAuthConfig.ownerEmail = undefined;
  });

  afterEach(async () => {
    await moduleRef.close();
    vi.clearAllMocks();
  });

  it('D-5: re-reads the factor after acquiring the login user lock, before issuing a session', async () => {
    const passwordHash = await bcrypt.hash('Password123!', 4);
    mockAuthRepository.findUserByEmail.mockResolvedValue({ ...mockUser, passwordHash });
    let enabled = false;
    mockTwoFactorService.isEnabled.mockImplementation(async () => enabled);
    mockTwoFactorChallenges.issue.mockResolvedValue({ token: 'challenge', expiresAt: new Date() });
    let announce!: () => void;
    let release!: () => void;
    const reachedLock = new Promise<void>((resolve) => { announce = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mockAuthRepository.lockUser.mockImplementation(async () => {
      announce();
      await gate;
      return { passwordHash, disabled: false };
    });
    // Exercise the real session service's fence contract, not just token signing.
    mockAuthSessions.start.mockImplementation(async (_input, fence) => await fence());
    const signingIn = service.login({ email: mockUser.email, password: 'Password123!' }, SESSION_CLIENT);
    try {
      await reachedLock;
      enabled = true; // Activation committed while login was waiting for the shared user lock.
      release();
      await expect(signingIn).resolves.toMatchObject({ twoFactorRequired: true, enrollmentRequired: false });
      expect(mockAuthSessions.start).not.toHaveBeenCalled();
      // The challenge is issued on the core contract: the sign-in kind, the one lifetime the sign-in
      // contract states, and the fingerprint of the very hash this login verified.
      expect(mockTwoFactorChallenges.issue).toHaveBeenCalledExactlyOnceWith(mockUser.id, {
        kind: 'signIn',
        ttlSeconds: 300,
        binding: passwordFingerprint(passwordHash),
      });
    } finally {
      release();
      await signingIn;
      mockTwoFactorService.isEnabled.mockImplementation(async () => false);
    }
  });

  describe('binding-derived sessions', () => {
    it.each([[true, 'ADMIN'], [false, 'MEMBER']] as const)('AC-9/10: global admin %s yields %s', async (admin, role) => {
      mockMembership.isGlobalAdmin.mockResolvedValue(admin);
      expect(await service.roleClaim('u1')).toBe(role);
      expect(mockMembership.isGlobalAdmin).toHaveBeenCalledWith('u1');
    });

    it('AC-11/12: lookup failure propagates before either token is signed', async () => {
      const error = new Error('binding lookup unavailable');
      mockMembership.isGlobalAdmin.mockRejectedValueOnce(error);
      mockAuthRepository.findUserByEmail.mockResolvedValue({ ...mockUser, passwordHash: await bcrypt.hash('Password123!', 4) });
      await expect(service.login({ email: mockUser.email, password: 'Password123!' }, SESSION_CLIENT)).rejects.toBe(error);
      expect(mockJwtStrategyProvider.signAsync).not.toHaveBeenCalled();
      expect(mockJwtRefreshStrategyProvider.signAsync).not.toHaveBeenCalled();
    });

    it('US-002 AC-12: issues one session and preserves exactly the response keys', async () => {
      const response = await service.issueSession(mockUser, SESSION_CLIENT);

      expect(Object.keys(response).sort()).toEqual(['accessToken', 'refreshToken', 'user']);
      expect(mockAuthSessions.start).toHaveBeenCalledWith(expect.objectContaining({
        userId: mockUser.id,
        expiresAt: expect.any(Date),
      }), undefined);
      const refreshClaims = (mockJwtRefreshStrategyProvider.signAsync as Mock).mock.calls[0][0];
      const accessClaims = (mockJwtStrategyProvider.signAsync as Mock).mock.calls[0][0];
      expect(refreshClaims).toEqual(expect.objectContaining({ sid: expect.any(String), jti: expect.any(String) }));
      expect(accessClaims).toEqual(expect.objectContaining({ sid: refreshClaims.sid }));
      // auth-sessions US-001: the session this issues records the client the sign-in presented.
      expect(mockAuthSessions.start).toHaveBeenCalledWith({
        userId: mockUser.id, sessionId: refreshClaims.sid, tokenId: refreshClaims.jti,
        expiresAt: expect.any(Date), client: SESSION_CLIENT,
      }, undefined);
    });

    it.each([true, false])('uses one role lookup for the response and claim (admin=%s)', async (admin) => {
      mockMembership.isGlobalAdmin.mockResolvedValueOnce(admin).mockResolvedValue(!admin);
      const response = await service.issueSession(mockUser, SESSION_CLIENT);
      const role = admin ? 'ADMIN' : 'MEMBER';
      expect(response.user.role).toBe(role);
      expect(mockJwtStrategyProvider.signAsync).toHaveBeenCalledWith(expect.objectContaining({ role }));
      expect(mockMembership.isGlobalAdmin).toHaveBeenCalledTimes(1);
    });

    it.each([true, false])('userResponse exposes only public fields (admin=%s)', async (admin) => {
      mockMembership.isGlobalAdmin.mockResolvedValue(admin);
      const response = await service.userResponse(mockUser);
      expect(response).toEqual({
        id: mockUser.id, email: mockUser.email, name: mockUser.name,
        role: admin ? 'ADMIN' : 'MEMBER', disabled: mockUser.disabled,
        createdAt: mockUser.createdAt, updatedAt: mockUser.updatedAt,
      });
      expect(response).not.toHaveProperty('passwordHash');
      expect(response).not.toHaveProperty('tokenVersion');
      expect(JSON.stringify(response)).not.toContain(mockUser.passwordHash);
    });

    it('re-reads the committed registration tokenVersion', async () => {
      let committed = false;
      mockMembership.afterCommit.mockImplementationOnce(async fn => { const user = await fn(); committed = true; return user; });
      mockAuthRepository.findUserById.mockImplementationOnce(async id => {
        expect(committed).toBe(true);
        expect(id).toBe(mockUser.id);
        return { ...mockUser, tokenVersion: 7 };
      });
      await service.register({ email: mockUser.email, password: 'Password123!' }, SESSION_CLIENT);
      expect(mockAuthRepository.findUserById).toHaveBeenCalledWith(mockUser.id);
      expect(mockJwtStrategyProvider.signAsync).toHaveBeenCalledWith(expect.objectContaining({ tokenVersion: 7 }));
    });
  });

  describe('register', () => {
    it('AC-12 (unit): hands the client the request presented to the session it starts', async () => {
      mockMembership.afterCommit.mockImplementationOnce(fn => fn());

      await service.register({ email: mockUser.email, name: mockUser.name, password: 'Password123!' }, SESSION_CLIENT);

      // The registration's own session records the device, so the row is not anonymous (auth-sessions US-001).
      expect(mockAuthSessions.start).toHaveBeenCalledWith(
        expect.objectContaining({ client: SESSION_CLIENT }),
        undefined,
      );
    });

    it('AC-14/18: records only registered for the created user', async () => {
      // Run the real transaction callback rather than skipping it in the afterCommit stub.
      mockMembership.afterCommit.mockImplementationOnce(fn => fn());
      await service.register({ email: mockUser.email, name: mockUser.name, password: 'Password123!' }, SESSION_CLIENT);
      expect(mockAuditRecorder.record).toHaveBeenCalledExactlyOnceWith({ key: 'auth.register', resourceType: 'user', resourceId: mockUser.id, projectId: null, summary: 'registered' });
    });
    it('AC-22: a locked registration refusal creates and records nothing', async () => {
      mockMembership.afterCommit.mockImplementationOnce(fn => fn());
      mockAuthRepository.findAnyUserAndCreate.mockResolvedValueOnce(null);
      await expect(service.register({ email: mockUser.email, password: 'Password123!' }, SESSION_CLIENT)).rejects.toMatchObject({ httpStatus: 403 });
      expect(mockTxManager.run).toHaveBeenCalled();
      expect(mockAuditRecorder.record).not.toHaveBeenCalled();
      expect(mockMembership.bindBaseline).not.toHaveBeenCalled();
    });
    it('should create a new user with bcrypt hashed password', async () => {
      const registerDto = {
        email: 'newuser@example.com',
        name: 'New User',
        password: 'Password123!',
      };

      mockAuthRepository.findAnyUserAndCreate.mockResolvedValueOnce({
        user: mockUser,
        firstUser: true,
      });

      const result = await service.register(registerDto, SESSION_CLIENT);

      expect(authRepo.findAnyUserAndCreate).toHaveBeenCalled();
      const createCall = (authRepo.findAnyUserAndCreate as Mock).mock.calls[0][0];
      expect(createCall.email).toBe(registerDto.email);
      expect(createCall.name).toBe(registerDto.name);

      // Verify bcrypt was used (passwordHash should not be plaintext)
      const hashedPassword = createCall.passwordHash;
      expect(hashedPassword).not.toBe(registerDto.password);
      expect(await bcrypt.compare(registerDto.password, hashedPassword)).toBe(true);

      expect(result).toHaveProperty('accessToken');
      expect(result).toHaveProperty('refreshToken');
      expect(result).toHaveProperty('user');
    });

    it('should return tokens and user data', async () => {
      const registerDto = {
        email: 'newuser@example.com',
        name: 'New User',
        password: 'Password123!',
      };

      mockAuthRepository.findAnyUserAndCreate.mockResolvedValueOnce({
        user: mockUser,
        firstUser: false,
      });

      const result = await service.register(registerDto, SESSION_CLIENT);

      // Should not return passwordHash
      expect(result.user).not.toHaveProperty('passwordHash');
      expect(result.user.email).toBe(mockUser.email);
      expect(result.user.name).toBe(mockUser.name);
      expect(result.accessToken).toBe('mock-token');
      expect(result.refreshToken).toMatch(/^e30\..+\.signature$/);
    });

    it('trusts the repository to handle the existence-check + create atomically', async () => {
      const registerDto = {
        email: 'race@example.com',
        name: 'Race User',
        password: 'Password123!',
      };

      mockAuthRepository.findAnyUserAndCreate.mockResolvedValueOnce({
        user: { ...mockUser },
        firstUser: true,
      });

      await service.register(registerDto, SESSION_CLIENT);

      // The service must NOT do its own write path (find-any + create) outside
      // one transaction — that is exactly the race the repository method
      // serializes. Its findAnyUser call is the sanctioned fast-path gate
      // (refuse before bcrypt when registration is closed), not a write path.
      expect(authRepo.createUser).not.toHaveBeenCalled();
      expect(authRepo.findAnyUserAndCreate).toHaveBeenCalledTimes(1);
    });

    it('binds the first user as Owner and every new user to the baseline', async () => {
      mockAuthRepository.findAnyUserAndCreate.mockResolvedValueOnce({
        user: { ...mockUser, id: 'first-user' },
        firstUser: true,
      });

      await service.register({ email: 'first@example.com', name: 'First', password: 'Password123!' }, SESSION_CLIENT);

      expect(mockMembership.bindOwnerIfFirst).toHaveBeenCalledWith('first-user', true);
      expect(mockMembership.bindBaseline).toHaveBeenCalledWith({ type: 'USER', id: 'first-user' });
    });

    it('does not bind Owner for a user that is not the first', async () => {
      mockAuthConfig.registrationEnabled = true;
      mockAuthRepository.findAnyUserAndCreate.mockResolvedValueOnce({
        user: { ...mockUser, id: 'second-user' },
        firstUser: false,
      });

      await service.register({ email: 'second@example.com', name: 'Second', password: 'Password123!' }, SESSION_CLIENT);

      expect(mockMembership.bindOwnerIfFirst).toHaveBeenCalledWith('second-user', false);
      expect(mockMembership.bindBaseline).toHaveBeenCalledWith({ type: 'USER', id: 'second-user' });
    });

    it('B4: a failed Owner binding rejects and issues no session', async () => {
      mockAuthConfig.registrationEnabled = true;
      mockAuthRepository.findUserByEmail.mockResolvedValueOnce(null);
      mockAuthRepository.findAnyUserAndCreate.mockResolvedValueOnce({
        user: { ...mockUser, id: 'first-user' },
        firstUser: true,
      });
      mockMembership.bindOwnerIfFirst.mockRejectedValueOnce(
        new NotFoundAppException({}, 'permissions.roleNotFound'),
      );

      await expect(
        service.register({ email: 'first@example.com', name: 'First', password: 'Password123!' }, SESSION_CLIENT),
      ).rejects.toBeInstanceOf(NotFoundAppException);

      // The user row and its bindings are one transaction, so the failed binding takes the row with it
      // and the Owner seat stays free. The response is the failure, never a session.
      expect(mockMembership.bindBaseline).not.toHaveBeenCalled();
      expect(mockJwtStrategyProvider.signAsync).not.toHaveBeenCalled();
    });
  });

  describe('owner bootstrap (KODA_OWNER_EMAIL)', () => {
    const dto = { email: 'other@koda.test', name: 'Other', password: 'Password123!' };

    it('refuses the first registration when the email is not the configured owner', async () => {
      mockAuthConfig.ownerEmail = 'owner@koda.test';
      mockAuthRepository.findAnyUser.mockResolvedValue(null);
      const hashSpy = vi.spyOn(bcrypt, 'hash');

      await expect(service.register(dto, SESSION_CLIENT)).rejects.toBeInstanceOf(ForbiddenAppException);

      // Refused before creating anything, and before paying for bcrypt.
      expect(mockAuthRepository.findAnyUserAndCreate).not.toHaveBeenCalled();
      expect(hashSpy).not.toHaveBeenCalled();
      expect(mockMembership.bindBaseline).not.toHaveBeenCalled();
      hashSpy.mockRestore();
    });

    it('accepts the first registration when the canonical email is the configured owner', async () => {
      mockAuthConfig.ownerEmail = 'owner@koda.test';
      mockAuthRepository.findAnyUser.mockResolvedValue(null);
      mockAuthRepository.findAnyUserAndCreate.mockResolvedValueOnce({
        user: { ...mockUser, id: 'owner-user', email: 'owner@koda.test' },
        firstUser: true,
      });

      // The whitespace and casing are the DTO's, not the owner email's: both sides are canonicalised.
      await service.register({ ...dto, email: ' Owner@Koda.test ' }, SESSION_CLIENT);

      expect(mockAuthRepository.findAnyUserAndCreate).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'owner@koda.test' }),
        { allowWhenUsersExist: false },
      );
      expect(mockMembership.bindOwnerIfFirst).toHaveBeenCalledWith('owner-user', true);
    });

    it('applies the owner rule only while the users table is empty', async () => {
      mockAuthConfig.ownerEmail = 'owner@koda.test';
      mockAuthConfig.registrationEnabled = true;
      // One user already exists, so the Owner seat is taken and the gate is open.
      mockAuthRepository.findAnyUser.mockResolvedValue({ id: 'owner-user' });
      mockAuthRepository.findAnyUserAndCreate.mockResolvedValueOnce({
        user: { ...mockUser, id: 'late-user' },
        firstUser: false,
      });

      await service.register(dto, SESSION_CLIENT);

      expect(mockAuthRepository.findAnyUserAndCreate).toHaveBeenCalled();
      expect(mockMembership.bindBaseline).toHaveBeenCalledWith({ type: 'USER', id: 'late-user' });
    });

    it('lets any email take the first registration when no owner email is configured', async () => {
      mockAuthConfig.ownerEmail = undefined;
      mockAuthRepository.findAnyUser.mockResolvedValue(null);
      mockAuthRepository.findAnyUserAndCreate.mockResolvedValueOnce({
        user: { ...mockUser, id: 'first-user' },
        firstUser: true,
      });

      await service.register(dto, SESSION_CLIENT);

      expect(mockAuthRepository.findAnyUserAndCreate).toHaveBeenCalled();
      expect(mockMembership.bindOwnerIfFirst).toHaveBeenCalledWith('first-user', true);
    });
  });

  describe('registration gate', () => {
    const dto = { email: 'late@example.com', name: 'Late', password: 'Password123!' };

    it('refuses before hashing when registration is closed and users exist', async () => {
      mockAuthRepository.findAnyUser.mockResolvedValueOnce({ id: 'existing' });
      const hashSpy = vi.spyOn(bcrypt, 'hash');

      await expect(service.register(dto, SESSION_CLIENT)).rejects.toBeInstanceOf(ForbiddenAppException);
      expect(mockAuthRepository.findAnyUserAndCreate).not.toHaveBeenCalled();
      expect(hashSpy).not.toHaveBeenCalled();
      hashSpy.mockRestore();
    });

    it('refuses when a concurrent registration won the bootstrap race', async () => {
      mockAuthRepository.findAnyUser.mockResolvedValueOnce(null);
      mockAuthRepository.findAnyUserAndCreate.mockResolvedValueOnce(null);

      await expect(service.register(dto, SESSION_CLIENT)).rejects.toBeInstanceOf(ForbiddenAppException);
    });

    it('passes the flag to the repository', async () => {
      mockAuthConfig.registrationEnabled = true;
      // No findAnyUser stub: the flag is on, so the fast-path gate (and its
      // findAnyUser call) is skipped entirely — that is part of the contract.
      mockAuthRepository.findAnyUserAndCreate.mockResolvedValueOnce({ user: mockUser, firstUser: false });

      await service.register(dto, SESSION_CLIENT);

      expect(mockAuthRepository.findAnyUserAndCreate).toHaveBeenCalledWith(
        expect.objectContaining({ email: dto.email }),
        { allowWhenUsersExist: true },
      );
    });

    it('normalises the email to lower case before writing', async () => {
      mockAuthConfig.registrationEnabled = true;
      mockAuthRepository.findUserByEmail.mockResolvedValueOnce(null);
      mockAuthRepository.findAnyUserAndCreate.mockResolvedValueOnce({ user: mockUser, firstUser: false });

      await service.register({ ...dto, email: '  Mixed@Example.COM ' }, SESSION_CLIENT);

      expect(mockAuthRepository.findUserByEmail).toHaveBeenCalledWith('mixed@example.com');
      expect(mockAuthRepository.findAnyUserAndCreate).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'mixed@example.com' }),
        { allowWhenUsersExist: true },
      );
    });

    it('rejects a case-variant duplicate when registration is open', async () => {
      mockAuthConfig.registrationEnabled = true;
      mockAuthRepository.findUserByEmail.mockResolvedValueOnce({ id: 'existing' });

      await expect(service.register({ ...dto, email: 'LATE@example.com' }, SESSION_CLIENT))
        .rejects.toBeInstanceOf(ConflictAppException);

      expect(mockAuthRepository.findAnyUserAndCreate).not.toHaveBeenCalled();
    });

    it('maps a unique violation from the locked create to a conflict', async () => {
      mockAuthConfig.registrationEnabled = true;
      mockAuthRepository.findUserByEmail.mockResolvedValueOnce(null);
      mockAuthRepository.findAnyUserAndCreate.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002', clientVersion: 'test', meta: { target: ['email'] },
        }),
      );

      await expect(service.register(dto, SESSION_CLIENT)).rejects.toBeInstanceOf(ConflictAppException);
    });
  });

  describe('registrationStatus', () => {
    it('is open on an empty user table even when the flag is off', async () => {
      mockAuthRepository.findAnyUser.mockResolvedValueOnce(null);
      expect(await service.registrationStatus()).toEqual({ open: true });
    });

    it('is closed when users exist and the flag is off', async () => {
      mockAuthRepository.findAnyUser.mockResolvedValueOnce({ id: 'u1' });
      expect(await service.registrationStatus()).toEqual({ open: false });
    });

    it('is open when the flag is on', async () => {
      mockAuthConfig.registrationEnabled = true;
      expect(await service.registrationStatus()).toEqual({ open: true });
    });
  });

  describe('login', () => {
    it('AC-9 (unit): hands the client the request presented to the session it starts', async () => {
      const password = 'Password123!';
      const hashedPassword = await bcrypt.hash(password, 4);
      mockAuthRepository.findUserByEmail.mockResolvedValue({ ...mockUser, passwordHash: hashedPassword });
      mockAuthRepository.lockUser.mockResolvedValue({ passwordHash: hashedPassword, disabled: false });

      await service.login({ email: mockUser.email, password }, SESSION_CLIENT);

      // The credential fence stays the second argument: the client did not displace it.
      expect(mockAuthSessions.start).toHaveBeenCalledWith(
        expect.objectContaining({ client: SESSION_CLIENT }),
        expect.any(Function),
      );
    });

    it('should return tokens for valid credentials', async () => {
      const password = 'Password123!';
      const hashedPassword = await bcrypt.hash(password, 12);
      const userWithHash = { ...mockUser, passwordHash: hashedPassword };

      mockAuthRepository.findUserByEmail.mockResolvedValue(userWithHash);
      // The lock still sees the password this sign-in verified.
      mockAuthRepository.lockUser.mockResolvedValue({ passwordHash: hashedPassword, disabled: false });

      const result = await service.login({
        email: mockUser.email,
        password,
      }, SESSION_CLIENT);

      expect(result).toHaveProperty('accessToken');
      expect(result).toHaveProperty('refreshToken');
      expect(result).toHaveProperty('user');
      if (!('accessToken' in result)) throw new Error('Expected a session, not a 2FA challenge');
      expect(result.user.email).toBe(mockUser.email);
    });

    // Branch fix B1: the session is created behind the user row lock every password write takes, so the
    // hash this sign-in verified is read again inside the transaction that writes the session.
    it('B1: hands the session-start fence that re-reads the proved hash under the user row lock', async () => {
      const password = 'Password123!';
      const hashedPassword = await bcrypt.hash(password, 4);
      mockAuthRepository.findUserByEmail.mockResolvedValue({ ...mockUser, passwordHash: hashedPassword });
      mockAuthRepository.lockUser.mockResolvedValue({ passwordHash: hashedPassword, disabled: false });

      await service.login({ email: mockUser.email, password }, SESSION_CLIENT);

      const fence = mockAuthSessions.start.mock.calls[0][1] as () => Promise<boolean>;
      expect(fence).toBeInstanceOf(Function);
      await expect(fence()).resolves.toBe(true);
      expect(mockAuthRepository.lockUser).toHaveBeenCalledWith(mockUser.id);
    });

    it.each([
      ['a concurrent change committed', { passwordHash: 'hash-of-the-winning-change', disabled: false }],
      ['the account was disabled concurrently', { passwordHash: 'hashed-password', disabled: true }],
      ['the user row is gone', null],
    ])('B1: the fence refuses when %s', async (_label, locked) => {
      const password = 'Password123!';
      const hashedPassword = await bcrypt.hash(password, 4);
      mockAuthRepository.findUserByEmail.mockResolvedValue({ ...mockUser, passwordHash: hashedPassword });
      mockAuthRepository.lockUser.mockResolvedValue(locked);

      await service.login({ email: mockUser.email, password }, SESSION_CLIENT);

      const fence = mockAuthSessions.start.mock.calls[0][1] as () => Promise<boolean>;
      await expect(fence()).resolves.toBe(false);
    });

    it('B1: a refused fence answers 401 like a wrong password, so no session is handed out', async () => {
      const password = 'Password123!';
      const hashedPassword = await bcrypt.hash(password, 4);
      mockAuthRepository.findUserByEmail.mockResolvedValue({ ...mockUser, passwordHash: hashedPassword });
      // The change committed while the request was hashing: `start` wrote no session.
      mockAuthSessions.start.mockResolvedValueOnce(false);

      await expect(service.login({ email: mockUser.email, password }, SESSION_CLIENT)).rejects.toBeInstanceOf(AuthException);
    });

    it('should throw 401 error for invalid password', async () => {
      mockAuthRepository.findUserByEmail.mockResolvedValue(mockUser);

      await expect(
        service.login({
          email: mockUser.email,
          password: 'wrongpassword',
        }, SESSION_CLIENT),
      ).rejects.toThrow(AppException);
    });

    it('AC-5: unknown email rejects with the invalid-credentials prefix', async () => {
      mockAuthRepository.findUserByEmail.mockResolvedValue(null);

      const error = await service.login({ email: 'nonexistent@example.com', password: 'Password123!' }, SESSION_CLIENT)
        .catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(AuthException);
      expect((error as AuthException).prefix).toBe('auth.invalidCredentials');
    });

    it('should throw 401 error for non-existent user', async () => {
      mockAuthRepository.findUserByEmail.mockResolvedValue(null);

      await expect(
        service.login({
          email: 'nonexistent@example.com',
          password: 'Password123!',
        }, SESSION_CLIENT),
      ).rejects.toThrow(AppException);
    });
  });

  describe('refresh', () => {
    it('should return new tokens with valid refresh token', async () => {
      mockAuthRepository.findUserById.mockResolvedValue(mockUser);
      mockAuthSessions.rotate.mockResolvedValue({ kind: 'rotated' });

      const result = await service.refresh({
        id: mockUser.id,
        name: mockUser.email,
        blacklisted: false,
        revoked: false,
        authorities: [],
        extra: { sessionId: 's1', tokenId: 't1' },
      }, REFRESH_CLIENT);

      expect(result).toHaveProperty('accessToken');
      expect(result).toHaveProperty('refreshToken');
      expect(result).toHaveProperty('user');
    });
  });

  describe('refresh (H1)', () => {
    it('AC-6: revoked principal still rejects with the generic auth prefix', async () => {
      const principal = {
        id: 'user-1', name: 'u', blacklisted: false, revoked: true, authorities: [],
      } as unknown as IPrincipal;
      const error = await service.refresh(principal, REFRESH_CLIENT)
        .catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(AuthException);
      expect((error as AuthException).prefix).toBe('auth');
    });

    it('throws AuthException when the refresh token is revoked (pre-logout tokenVersion)', async () => {
      const principal = {
        id: 'user-1', name: 'u', blacklisted: false, revoked: true, authorities: [],
      } as unknown as IPrincipal;
      await expect(service.refresh(principal, REFRESH_CLIENT)).rejects.toThrow(AuthException);
    });

    it('still refreshes for a non-revoked principal', async () => {
      mockAuthRepository.findUserById.mockResolvedValue({ id: 'user-1', email: 'e@x', tokenVersion: 3, passwordHash: 'h' });
      mockAuthSessions.rotate.mockResolvedValue({ kind: 'rotated' });
      const principal = {
        id: 'user-1', name: 'u', blacklisted: false, revoked: false, authorities: [],
        extra: { sessionId: 's1', tokenId: 't1' },
      } as unknown as IPrincipal;
      const out = await service.refresh(principal, REFRESH_CLIENT);
      expect(out.accessToken).toBeDefined();
      expect(out.refreshToken).toBeDefined();
    });

    // auth-sessions US-003 + fix round 1 (F1): a session-carrying refresh continues the *same* session
    // through the store's conditional rotation, so a concurrent logout either wins the row or loses to it.
    it('rotates the presented session instead of starting a new one', async () => {
      mockAuthRepository.findUserById.mockResolvedValue({ id: 'user-1', email: 'e@x', tokenVersion: 0, passwordHash: 'h' });
      mockAuthSessions.rotate.mockResolvedValue({ kind: 'rotated' });
      const decode = (token: string): Record<string, unknown> =>
        JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>;
      mockJwtStrategyProvider.signAsync.mockImplementation(async (payload: Record<string, unknown>) =>
        `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`);
      mockJwtRefreshStrategyProvider.signAsync.mockImplementation(async (payload: Record<string, unknown>) =>
        `e30.${Buffer.from(JSON.stringify({ ...payload, exp: 2_000_000_000 })).toString('base64url')}.sig`);
      const principal = {
        id: 'user-1', name: 'u', blacklisted: false, revoked: false, authorities: [],
        extra: { sessionId: 's1', tokenId: 't1' },
      } as unknown as IPrincipal;

      const out = await service.refresh(principal, REFRESH_CLIENT);

      expect(mockAuthSessions.start).not.toHaveBeenCalled();
      expect(mockAuthSessions.rotate).toHaveBeenCalledOnce();
      const input = mockAuthSessions.rotate.mock.calls[0][0] as {
        sessionId: string; presentedTokenId: string; nextTokenId: string; nextExpiresAt: Date; now: Date;
        client: { uaHash: string; ip: string | null };
      };
      expect(input).toMatchObject({ sessionId: 's1', presentedTokenId: 't1' });
      // auth-passwords US-005: the client the request presented reaches the rotation, which binds the
      // first use to it.
      expect(input.client).toEqual(REFRESH_CLIENT);
      expect(typeof input.nextTokenId).toBe('string');
      expect(input.nextExpiresAt).toEqual(new Date(2_000_000_000 * 1000));
      expect(input.now).toBeInstanceOf(Date);
      // The returned pair names the session it continued, and the token the rotation inserted.
      expect(decode(out.accessToken)['sid']).toBe('s1');
      expect(decode(out.refreshToken)['sid']).toBe('s1');
      expect(decode(out.refreshToken)['jti']).toBe(input.nextTokenId);
      expect(out.user).toBeDefined();
    });

    it('refuses a pair when the rotation answers invalid (dead or expired session)', async () => {
      mockAuthRepository.findUserById.mockResolvedValue({ id: 'user-1', email: 'e@x', tokenVersion: 0, passwordHash: 'h' });
      mockAuthSessions.rotate.mockResolvedValue({ kind: 'invalid' });
      const principal = {
        id: 'user-1', name: 'u', blacklisted: false, revoked: false, authorities: [],
        extra: { sessionId: 's1', tokenId: 't1' },
      } as unknown as IPrincipal;

      await expect(service.refresh(principal, REFRESH_CLIENT)).rejects.toBeInstanceOf(AuthException);
      // An invalid session is not evidence of theft: nothing is recorded.
      expect(mockAuditRecorder.record).not.toHaveBeenCalled();
      expect(mockAuditRecorder.audited).not.toHaveBeenCalled();
    });

    it('refuses and evicts the session cache when the rotation detects reuse', async () => {
      mockAuthRepository.findUserById.mockResolvedValue({ id: 'user-1', email: 'e@x', tokenVersion: 0, passwordHash: 'h' });
      mockAuthSessions.rotate.mockResolvedValue({ kind: 'reused', userId: 'user-1' });
      const principal = {
        id: 'user-1', name: 'u', blacklisted: false, revoked: false, authorities: [],
        extra: { sessionId: 's1', tokenId: 't1' },
      } as unknown as IPrincipal;

      await expect(service.refresh(principal, REFRESH_CLIENT)).rejects.toBeInstanceOf(AuthException);
      // The reuse revoked the session; the cached `{ active: true }` must not outlive it.
      expect(mockCacheManager.invalidate).toHaveBeenCalledWith(['auth-session', 's1']);
      // The revocation committed inside `rotate`, so the entry is recorded after it, in its own transaction.
      expect(mockAuditRecorder.record).toHaveBeenCalledWith({
        key: 'session.refresh',
        resourceType: 'user',
        resourceId: 'user-1',
        projectId: null,
        summary: 'refresh token reuse; session revoked',
      });
    });

    it('AC-9: answers the new pair and records the recovery with the presenting IP', async () => {
      mockAuthRepository.findUserById.mockResolvedValue({ id: 'user-1', email: 'e@x', tokenVersion: 0, passwordHash: 'h' });
      mockAuthSessions.rotate.mockResolvedValue({ kind: 'recovered', ip: '198.51.100.9' });
      const principal = {
        id: 'user-1', name: 'u', blacklisted: false, revoked: false, authorities: [],
        extra: { sessionId: 's1', tokenId: 't1' },
      } as unknown as IPrincipal;

      const result = await service.refresh(principal, REFRESH_CLIENT);

      expect(result.accessToken).toEqual(expect.any(String));
      expect(result.refreshToken).toEqual(expect.any(String));
      // A thief replaying a stolen newest token takes this path too, so it goes on the record.
      expect(mockAuditRecorder.record).toHaveBeenCalledWith({
        key: 'session.refresh',
        resourceType: 'user',
        resourceId: 'user-1',
        projectId: null,
        summary: 'refresh token lost-response recovery; session kept; ip 198.51.100.9',
      });
      expect(mockCacheManager.invalidate).not.toHaveBeenCalled();
    });

    it('AC-10: a recovery with no presenting IP records the summary ending in `; ip unknown`', async () => {
      mockAuthRepository.findUserById.mockResolvedValue({ id: 'user-1', email: 'e@x', tokenVersion: 0, passwordHash: 'h' });
      mockAuthSessions.rotate.mockResolvedValue({ kind: 'recovered', ip: null });
      const principal = {
        id: 'user-1', name: 'u', blacklisted: false, revoked: false, authorities: [],
        extra: { sessionId: 's1', tokenId: 't1' },
      } as unknown as IPrincipal;

      await service.refresh(principal, { uaHash: 'ua-hash-1', ip: null });

      expect(mockAuditRecorder.record).toHaveBeenCalledWith({
        key: 'session.refresh',
        resourceType: 'user',
        resourceId: 'user-1',
        projectId: null,
        summary: 'refresh token lost-response recovery; session kept; ip unknown',
      });
    });

    it('a rejecting recovery audit still answers the new pair and logs the failure', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      mockAuthRepository.findUserById.mockResolvedValue({ id: 'user-1', email: 'e@x', tokenVersion: 0, passwordHash: 'h' });
      mockAuthSessions.rotate.mockResolvedValue({ kind: 'recovered', ip: '198.51.100.9' });
      mockAuditRecorder.record.mockRejectedValue(new Error('audit storage unavailable'));
      const principal = {
        id: 'user-1', name: 'u', blacklisted: false, revoked: false, authorities: [],
        extra: { sessionId: 's1', tokenId: 't1' },
      } as unknown as IPrincipal;

      await expect(service.refresh(principal, REFRESH_CLIENT)).resolves.toMatchObject({ accessToken: expect.any(String) });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('audit storage unavailable'));
      warn.mockRestore();
    });

    // auth-sessions US-004 AC-13: the revocation is already committed when the entry is written, so a
    // failed record must not turn a 401 into a 500 — and must not go unreported.
    it('US-004 AC-13: a rejecting reuse audit still answers 401 and logs the failure', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      mockAuthRepository.findUserById.mockResolvedValue({ id: 'user-1', email: 'e@x', tokenVersion: 0, passwordHash: 'h' });
      mockAuthSessions.rotate.mockResolvedValue({ kind: 'reused', userId: 'user-1' });
      const auditError = new Error('audit storage unavailable');
      mockAuditRecorder.record.mockRejectedValue(auditError);
      const principal = {
        id: 'user-1', name: 'u', blacklisted: false, revoked: false, authorities: [],
        extra: { sessionId: 's1', tokenId: 't1' },
      } as unknown as IPrincipal;

      await expect(service.refresh(principal, REFRESH_CLIENT)).rejects.toBeInstanceOf(AuthException);
      expect(mockAuditRecorder.record).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('audit storage unavailable'));
      warn.mockRestore();
    });

    it('refuses a token that names a session but no token id', async () => {
      mockAuthRepository.findUserById.mockResolvedValue({ id: 'user-1', email: 'e@x', tokenVersion: 0, passwordHash: 'h' });
      const principal = {
        id: 'user-1', name: 'u', blacklisted: false, revoked: false, authorities: [],
        extra: { sessionId: 's1' },
      } as unknown as IPrincipal;

      await expect(service.refresh(principal, REFRESH_CLIENT)).rejects.toBeInstanceOf(AuthException);
      expect(mockAuthSessions.rotate).not.toHaveBeenCalled();
      expect(mockAuthSessions.start).not.toHaveBeenCalled();
    });

    // A refresh JWT minted before sessions names neither claim: it is refused before any write, so every
    // user signs in once after the deploy instead of the API guessing at a session for it.
    it('refuses a legacy refresh token that names no session, writing nothing', async () => {
      mockAuthRepository.findUserById.mockResolvedValue({ id: 'user-1', email: 'e@x', tokenVersion: 0, passwordHash: 'h' });
      const principal = {
        id: 'user-1', name: 'u', blacklisted: false, revoked: false, authorities: [], extra: {},
      } as unknown as IPrincipal;

      await expect(service.refresh(principal, REFRESH_CLIENT)).rejects.toBeInstanceOf(AuthException);

      expect(mockAuthSessions.rotate).not.toHaveBeenCalled();
      expect(mockAuthSessions.start).not.toHaveBeenCalled();
      expect(mockJwtStrategyProvider.signAsync).not.toHaveBeenCalled();
      expect(mockJwtRefreshStrategyProvider.signAsync).not.toHaveBeenCalled();
    });
  });

  describe('disabled users', () => {
    it('login rejects a disabled user with the same error as a bad password', async () => {
      const passwordHash = await bcrypt.hash('Password123!', 4);
      mockAuthRepository.findUserByEmail.mockResolvedValueOnce({ ...mockUser, passwordHash, disabled: true });

      await expect(service.login({ email: mockUser.email, password: 'Password123!' }, SESSION_CLIENT)).rejects.toBeInstanceOf(AuthException);
    });

    it('refresh refuses to mint tokens for a disabled user', async () => {
      mockAuthRepository.findUserById.mockResolvedValueOnce({ ...mockUser, disabled: true });

      // A session-bound token reaches the user lookup, so the refusal is the disabled check and not a
      // missing claim.
      await expect(service.refresh({
        id: mockUser.id, revoked: false, extra: { sessionId: 's1', tokenId: 't1' },
      } as unknown as IPrincipal, REFRESH_CLIENT)).rejects.toBeInstanceOf(AuthException);
      expect(mockAuthSessions.rotate).not.toHaveBeenCalled();
    });

    it('refresh refuses when the user row is gone', async () => {
      mockAuthRepository.findUserById.mockResolvedValueOnce(null);

      await expect(service.refresh({
        id: 'deleted-user', revoked: false, extra: { sessionId: 's1', tokenId: 't1' },
      } as unknown as IPrincipal, REFRESH_CLIENT)).rejects.toBeInstanceOf(AuthException);
      expect(mockAuthSessions.rotate).not.toHaveBeenCalled();
    });
  });

  describe('validateUser', () => {
    it('should return user for valid principal', async () => {
      mockAuthRepository.findUserById.mockResolvedValue(mockUser);

      const result = await service.validateUser({
        id: mockUser.id,
        name: mockUser.name,
        blacklisted: false,
        revoked: false,
        authorities: ['MEMBER'],
      });

      expect(result).toEqual(mockUser);
      expect(authRepo.findUserById).toHaveBeenCalledWith(mockUser.id);
    });

    it('should return null if user not found', async () => {
      mockAuthRepository.findUserById.mockResolvedValue(null);

      const result = await service.validateUser({
        id: 'nonexistent-id',
        name: 'nonexistent',
        blacklisted: false,
        revoked: false,
        authorities: ['MEMBER'],
      });

      expect(result).toBeNull();
    });
  });

  describe('JWT token generation', () => {
    it('should generate access token with correct payload', async () => {
      const token = await service.generateAccessToken(mockUser.id, mockUser.email, 'MEMBER', mockUser.tokenVersion, 's1');

      expect(token).toBe('mock-token');
      expect(mockJwtStrategyProvider.signAsync).toHaveBeenCalledWith({
        sub: mockUser.id,
        email: mockUser.email,
        role: 'MEMBER',
        tokenVersion: mockUser.tokenVersion,
        sid: 's1',
      });
    });

    it('should generate refresh token', async () => {
      const token = await service.generateRefreshToken(mockUser.id, mockUser.tokenVersion, 's1', 't1');

      expect(token).toMatch(/^e30\..+\.signature$/);
      expect(mockJwtRefreshStrategyProvider.signAsync).toHaveBeenCalledWith({
        sub: mockUser.id,
        tokenVersion: mockUser.tokenVersion,
        sid: 's1',
        jti: 't1',
      });
    });

    it('should include sub, email, role, and tokenVersion in JWT payload', async () => {
      const token = await service.generateAccessToken(mockUser.id, mockUser.email, 'ADMIN', 2, 's1');

      expect(token).toBe('mock-token');
      const callArgs = (mockJwtStrategyProvider.signAsync as Mock).mock.calls[0][0];
      expect(callArgs.sub).toBe(mockUser.id);
      expect(callArgs.email).toBe(mockUser.email);
      expect(callArgs.role).toBe('ADMIN');
      expect(callArgs.tokenVersion).toBe(2);
      expect(callArgs.sid).toBe('s1');
    });
  });

  describe('logout', () => {
    it('AC-1/2: audits the token-version bump with the logout entry', async () => {
      mockAuthRepository.bumpTokenVersion.mockResolvedValue(1);

      await service.logout(mockUser.id);

      expect(mockAuditRecorder.audited).toHaveBeenCalledTimes(1);
      const [work, entriesOf] = mockAuditRecorder.audited.mock.calls[0];
      expect(await work()).toBe(1);
      expect(authRepo.bumpTokenVersion).toHaveBeenCalledWith(mockUser.id);
      expect(entriesOf(1)).toEqual({
        key: 'session.logout', resourceType: 'user', resourceId: mockUser.id,
        projectId: null, summary: 'logged out',
      });
    });

    it('AC-3: does not invalidate cache when audit recording rejects', async () => {
      const error = new Error('audit failed');
      mockAuditRecorder.audited.mockRejectedValueOnce(error);

      await expect(service.logout(mockUser.id)).rejects.toBe(error);
      expect(mockCacheManager.invalidate).not.toHaveBeenCalled();
    });

    it('AC-7/8: invalidates both token-version and auth-state caches after auditing', async () => {
      mockAuthRepository.bumpTokenVersion.mockResolvedValue(1);

      await service.logout(mockUser.id);

      expect(mockCacheManager.invalidate).toHaveBeenCalledWith(`USER:${mockUser.id}`, { mode: 'tag' });
      expect(mockCacheManager.invalidate).toHaveBeenCalledWith(['user-auth-state', mockUser.id]);
    });

    // auth-sessions US-003 — a logout that names a session ends that session only.
    it('US-003 AC-12: without a sessionId it bumps tokenVersion and calls no session method', async () => {
      mockAuthRepository.bumpTokenVersion.mockResolvedValue(1);

      await service.logout(mockUser.id);

      expect(authRepo.bumpTokenVersion).toHaveBeenCalledWith(mockUser.id);
      expect(mockAuthSessions.revoke).not.toHaveBeenCalled();
      expect(mockAuthSessions.isActive).not.toHaveBeenCalled();
      expect(mockAuthSessions.start).not.toHaveBeenCalled();
    });

    it('US-003 AC-13: a refused revoke (already ended, or another owner) still records the logout entry', async () => {
      mockAuthSessions.revoke.mockResolvedValue(false);

      await service.logout(mockUser.id, 's1');

      expect(mockAuditRecorder.audited).toHaveBeenCalledTimes(1);
      const [work, entriesOf] = mockAuditRecorder.audited.mock.calls[0] as unknown as [
        () => Promise<boolean>,
        (result: boolean) => unknown,
      ];
      await expect(work()).resolves.toBe(false);
      expect(entriesOf(false)).toEqual({
        key: 'session.logout', resourceType: 'user', resourceId: mockUser.id,
        projectId: null, summary: 'logged out',
      });
      expect(mockAuthRepository.bumpTokenVersion).not.toHaveBeenCalled();
    });

    it('revokes the named session for its owner inside the audited transaction and evicts its cache key', async () => {
      mockAuthSessions.revoke.mockResolvedValue(true);

      await service.logout(mockUser.id, 's1');

      expect(mockAuthSessions.revoke).toHaveBeenCalledWith('s1', mockUser.id, 'logout', expect.any(Date));
      // The revoke is the audited work, so both commit or roll back together.
      const [work] = mockAuditRecorder.audited.mock.calls[0] as unknown as [() => Promise<boolean>];
      await work();
      expect(mockAuthSessions.revoke).toHaveBeenCalledTimes(2);
      // One device ending must not end the others: no tokenVersion bump, no user cache eviction.
      expect(mockAuthRepository.bumpTokenVersion).not.toHaveBeenCalled();
      expect(mockCacheManager.invalidate).toHaveBeenCalledWith(['auth-session', 's1']);
      expect(mockCacheManager.invalidate).not.toHaveBeenCalledWith(`USER:${mockUser.id}`, { mode: 'tag' });
      expect(mockCacheManager.invalidate).not.toHaveBeenCalledWith(['user-auth-state', mockUser.id]);
    });
  });

  describe('changePassword (auth-passwords US-003)', () => {
    const currentPassword = 'Current123!Aa';
    const newPassword = 'Replacement123!Aa';
    const principal = {
      actorType: 'user' as const, id: mockUser.id, role: 'MEMBER' as const, email: mockUser.email,
      name: 'U', blacklisted: false, revoked: false, authorities: [], sessionId: 's-caller',
    };

    beforeEach(async () => {
      const passwordHash = await bcrypt.hash(currentPassword, 4);
      mockAuthRepository.findUserById.mockResolvedValue({ ...mockUser, passwordHash });
      // The row lock re-reads the row the checks above read: no concurrent change, no disable.
      mockAuthRepository.lockUser.mockResolvedValue({ passwordHash, disabled: false });
      // The caller's session is still live when the transaction revalidates it.
      mockAuthSessions.isActive.mockResolvedValue(true);
      mockAuthSessions.revokeAllForUser.mockResolvedValue([]);
      mockPasswordResetTokens.discardUnusedFor.mockResolvedValue(1);
    });

    it('AC-14: deletes the user outstanding reset tokens inside the audited work', async () => {
      const order: string[] = [];
      mockAuditRecorder.audited.mockImplementationOnce(async <T>(fn: () => Promise<T>) => {
        order.push('audited');
        return fn();
      });
      mockPasswordResetTokens.discardUnusedFor.mockImplementationOnce(async () => {
        order.push('discard');
        return 1;
      });

      await service.changePassword(principal, { currentPassword, newPassword });

      expect(mockPasswordResetTokens.discardUnusedFor).toHaveBeenCalledWith(mockUser.id);
      // Inside the transaction the audit entry covers, so a rollback leaves the links in place too.
      expect(order).toEqual(['audited', 'discard']);
    });

    it('AC-14: a refused audited work never discards the reset tokens', async () => {
      const error = new Error('audit storage unavailable');
      mockAuditRecorder.audited.mockRejectedValueOnce(error);

      await expect(service.changePassword(principal, { currentPassword, newPassword })).rejects.toBe(error);

      expect(mockPasswordResetTokens.discardUnusedFor).not.toHaveBeenCalled();
    });

    it('AC-14: a wrong current password never discards the reset tokens', async () => {
      await expect(
        service.changePassword(principal, { currentPassword: 'wrong', newPassword }),
      ).rejects.toBeInstanceOf(ForbiddenAppException);

      expect(mockPasswordResetTokens.discardUnusedFor).not.toHaveBeenCalled();
    });

    it('B1: re-reads the verified hash under the user row lock and refuses a stale change without writes', async () => {
      // A concurrent change committed first: the account password is no longer the one proved above.
      mockAuthRepository.lockUser.mockResolvedValueOnce({ passwordHash: 'hash-of-the-winning-change', disabled: false });

      await expect(service.changePassword(principal, { currentPassword, newPassword }))
        .rejects.toBeInstanceOf(ForbiddenAppException);

      expect(mockAuthRepository.lockUser).toHaveBeenCalledWith(mockUser.id);
      expect(mockAuthRepository.updatePasswordHash).not.toHaveBeenCalled();
      expect(mockAuthSessions.revokeAllForUser).not.toHaveBeenCalled();
      expect(mockPasswordResetTokens.discardUnusedFor).not.toHaveBeenCalled();
      expect(mockCacheManager.invalidate).not.toHaveBeenCalled();
    });

    // Branch fix B2: an administrative disable that commits while this request verifies or hashes is only
    // visible under the lock, and it must beat the write the way the refusal above the transaction does.
    it('B2: refuses with 401 when the account was disabled under the lock, writing nothing', async () => {
      mockAuthRepository.lockUser.mockResolvedValueOnce({ passwordHash: 'hashed-password', disabled: true });

      await expect(service.changePassword(principal, { currentPassword, newPassword }))
        .rejects.toBeInstanceOf(AuthException);

      expect(mockAuthRepository.updatePasswordHash).not.toHaveBeenCalled();
      expect(mockAuthSessions.revokeAllForUser).not.toHaveBeenCalled();
      expect(mockPasswordResetTokens.discardUnusedFor).not.toHaveBeenCalled();
    });

    it('B1/B2: treats a user row that vanished under the lock as a signed-out account', async () => {
      mockAuthRepository.lockUser.mockResolvedValueOnce(null);

      await expect(service.changePassword(principal, { currentPassword, newPassword }))
        .rejects.toBeInstanceOf(AuthException);
      expect(mockAuthRepository.updatePasswordHash).not.toHaveBeenCalled();
    });

    it('B1: refuses with 401 when the caller session is no longer live under the lock', async () => {
      // The change that won revoked every other session of the user, this caller's included.
      mockAuthSessions.isActive.mockResolvedValueOnce(false);

      await expect(service.changePassword(principal, { currentPassword, newPassword }))
        .rejects.toBeInstanceOf(AuthException);

      expect(mockAuthSessions.isActive).toHaveBeenCalledWith('s-caller', expect.any(Date));
      expect(mockAuthRepository.updatePasswordHash).not.toHaveBeenCalled();
      expect(mockAuthSessions.revokeAllForUser).not.toHaveBeenCalled();
    });

    it('B1/B2: locks the user row before the hash re-check, the session revalidation and the writes', async () => {
      await service.changePassword(principal, { currentPassword, newPassword });

      const order = (mock: { mock: { invocationCallOrder: number[] } }): number => mock.mock.invocationCallOrder[0];
      expect(order(mockAuthRepository.lockUser)).toBeLessThan(order(mockAuthSessions.isActive));
      expect(order(mockAuthSessions.isActive)).toBeLessThan(order(mockAuthRepository.updatePasswordHash));
      expect(order(mockAuthRepository.updatePasswordHash)).toBeLessThan(order(mockAuthSessions.revokeAllForUser));
      expect(order(mockAuthSessions.revokeAllForUser)).toBeLessThan(order(mockPasswordResetTokens.discardUnusedFor));
    });
  });

  describe('revokeOtherSessions (account-sessions US-005)', () => {
    const principal = {
      actorType: 'user' as const, id: mockUser.id, role: 'MEMBER' as const, email: mockUser.email,
      name: 'U', blacklisted: false, revoked: false, authorities: [], sessionId: 's-caller',
    };

    // Branch fix M1: one lock per session, and sessions never wait on each other, so the evictions are
    // independent. Both invalidations must be in flight before either one answers; awaiting them in turn
    // would make a user with many sessions pay the sum of their round-trips.
    it('M1: evicts every revoked session cache key concurrently', async () => {
      mockAuthSessions.revokeAllForUser.mockResolvedValue(['s-a', 's-b']);
      const started: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      mockCacheManager.invalidate.mockImplementation(async (key: string[]) => {
        started.push(String(key[1]));
        await gate;
      });

      const pending = service.revokeOtherSessions(principal);
      for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
      const startedBeforeRelease = [...started];
      release();
      await expect(pending).resolves.toBe(2);

      expect(startedBeforeRelease).toEqual(['s-a', 's-b']);
      expect(mockCacheManager.invalidate).toHaveBeenCalledWith(['auth-session', 's-a']);
      expect(mockCacheManager.invalidate).toHaveBeenCalledWith(['auth-session', 's-b']);
    });

    it('records the count in one session.revoke entry and evicts nothing for other users sessions', async () => {
      mockAuthSessions.revokeAllForUser.mockResolvedValue([]);

      await expect(service.revokeOtherSessions(principal)).resolves.toBe(0);

      expect(mockAuthSessions.revokeAllForUser).toHaveBeenCalledWith(mockUser.id, 'user-revoke', expect.any(Date), 's-caller');
      const [, entriesOf] = mockAuditRecorder.audited.mock.calls[0];
      expect(entriesOf([])).toEqual({
        key: 'session.revoke', resourceType: 'user', resourceId: mockUser.id,
        projectId: null, summary: 'other sessions revoked: 0',
      });
      expect(mockCacheManager.invalidate).not.toHaveBeenCalled();
    });

    it('refuses a principal without its own session before revoking anything', async () => {
      await expect(service.revokeOtherSessions({ ...principal, actorType: 'agent' } as never))
        .rejects.toBeInstanceOf(AuthException);

      expect(mockAuthSessions.revokeAllForUser).not.toHaveBeenCalled();
    });
  });

  /**
   * account-2fa: the code step of a two-factor sign-in. The challenge guard has already claimed the
   * attempt; the completion spends the challenge and issues the session behind the password fence.
   */
  describe('completeTwoFactorLogin', () => {
    const challenge: TwoFactorChallenge = {
      id: 'challenge-1',
      userId: mockUser.id,
      kind: 'signIn',
      binding: 'fingerprint-of-stored-hash',
      attempts: 1,
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    };

    it('spends the challenge and issues a session for its user', async () => {
      mockTwoFactorChallenges.consume.mockResolvedValueOnce(true);

      const response = await service.completeTwoFactorLogin(challenge, SESSION_CLIENT);

      expect(Object.keys(response).sort()).toEqual(['accessToken', 'refreshToken', 'user']);
      expect(mockTwoFactorChallenges.consume).toHaveBeenCalledExactlyOnceWith(challenge.id);
      expect(mockAuthSessions.start).toHaveBeenCalledWith(expect.objectContaining({ userId: mockUser.id, client: SESSION_CLIENT }), expect.any(Function));
    });

    it('refuses a challenge another request already spent, issuing nothing', async () => {
      mockTwoFactorChallenges.consume.mockResolvedValueOnce(false);

      await expect(service.completeTwoFactorLogin(challenge, SESSION_CLIENT)).rejects.toBeInstanceOf(AuthException);
      expect(mockAuthSessions.start).not.toHaveBeenCalled();
      expect(mockAuthRepository.findUserById).not.toHaveBeenCalled();
    });

    it('refuses a user disabled between the password step and the code step', async () => {
      mockTwoFactorChallenges.consume.mockResolvedValueOnce(true);
      mockAuthRepository.findUserById.mockResolvedValue({ ...mockUser, disabled: true });

      await expect(service.completeTwoFactorLogin(challenge, SESSION_CLIENT)).rejects.toBeInstanceOf(AuthException);
      expect(mockAuthSessions.start).not.toHaveBeenCalled();
    });

    it('fences the session on the password hash the challenge was minted against', async () => {
      mockTwoFactorChallenges.consume.mockResolvedValueOnce(true);
      mockAuthRepository.lockUser.mockResolvedValue({ passwordHash: mockUser.passwordHash, disabled: false });

      await service.completeTwoFactorLogin(challenge, SESSION_CLIENT);

      const fence = mockAuthSessions.start.mock.calls[0][1] as () => Promise<boolean>;
      // The stored hash is unchanged since the password step, so its fingerprint is the one the challenge
      // carries — the value the password step itself wrote.
      expect(passwordFingerprint(mockUser.passwordHash)).not.toBe(challenge.binding);
      await expect(fence()).resolves.toBe(false);
    });

    it('lets the fence through when the stored hash is the one the challenge was minted against', async () => {
      mockTwoFactorChallenges.consume.mockResolvedValueOnce(true);
      mockAuthRepository.lockUser.mockResolvedValue({ passwordHash: mockUser.passwordHash, disabled: false });

      await service.completeTwoFactorLogin(
        { ...challenge, binding: passwordFingerprint(mockUser.passwordHash) },
        SESSION_CLIENT,
      );

      const fence = mockAuthSessions.start.mock.calls[0][1] as () => Promise<boolean>;
      await expect(fence()).resolves.toBe(true);
      expect(mockAuthRepository.lockUser).toHaveBeenCalledWith(mockUser.id);
    });

    it('refuses at the session fence when the factor was disabled after the challenge was spent', async () => {
      mockTwoFactorChallenges.consume.mockResolvedValueOnce(true);
      mockTwoFactorChallenges.lockEnabledFactor.mockResolvedValueOnce(false);
      mockAuthRepository.lockUser.mockResolvedValue({ passwordHash: mockUser.passwordHash, disabled: false });
      // Exercise the same fence/start contract as the session service, not just the early user read.
      mockAuthSessions.start.mockImplementationOnce(async (_input, fence) => await fence());

      await expect(service.completeTwoFactorLogin(
        { ...challenge, binding: passwordFingerprint(mockUser.passwordHash) },
        SESSION_CLIENT,
      )).rejects.toBeInstanceOf(AuthException);
      expect(mockTwoFactorChallenges.lockEnabledFactor).toHaveBeenCalledExactlyOnceWith(mockUser.id);
      expect(mockAuthRepository.lockUser.mock.invocationCallOrder[0])
        .toBeLessThan(mockTwoFactorChallenges.lockEnabledFactor.mock.invocationCallOrder[0]);
    });

    it('refuses under the lock when the password changed and the account is gone', async () => {
      mockTwoFactorChallenges.consume.mockResolvedValueOnce(true);
      mockAuthRepository.lockUser.mockResolvedValue(null);

      await service.completeTwoFactorLogin(
        { ...challenge, binding: passwordFingerprint(mockUser.passwordHash) },
        SESSION_CLIENT,
      );

      const fence = mockAuthSessions.start.mock.calls[0][1] as () => Promise<boolean>;
      await expect(fence()).resolves.toBe(false);
    });
  });

  /**
   * account-2fa US-008: the enrollment step (branch fix B2/B4). It turns a factor on, so unlike the code
   * step it has state of its own to protect: the challenge's password proof must be re-checked before any
   * of that state is written, and the session must commit with it rather than after it.
   */
  describe('completeTwoFactorEnrollment', () => {
    const enrollment: TwoFactorChallenge = {
      id: 'challenge-2',
      userId: mockUser.id,
      kind: 'enrollment',
      binding: passwordFingerprint(mockUser.passwordHash),
      attempts: 1,
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    };

    it('enables the factor and starts the session inside one transaction, after the lock proves the challenge', async () => {
      mockAuthRepository.lockUser.mockResolvedValue({ passwordHash: mockUser.passwordHash, disabled: false });
      mockTwoFactorChallenges.consume.mockResolvedValueOnce(true);
      mockTwoFactorService.enable.mockResolvedValueOnce({ recoveryCodes: ['AAAAA-BBBBB'] });

      const response = await service.completeTwoFactorEnrollment(enrollment, '123456', SESSION_CLIENT);

      expect(response.recoveryCodes).toEqual(['AAAAA-BBBBB']);
      expect(response.accessToken).toEqual('mock-token');
      expect(mockTwoFactorService.enable).toHaveBeenCalledWith(mockUser.id, '123456');
      const order = (mock: Mock) => mock.mock.invocationCallOrder[0];
      expect(order(mockTxManager.run as unknown as Mock)).toBeLessThan(order(mockAuthRepository.lockUser));
      expect(order(mockAuthRepository.lockUser)).toBeLessThan(order(mockTwoFactorChallenges.consume));
      expect(order(mockTwoFactorChallenges.consume)).toBeLessThan(order(mockTwoFactorService.enable as unknown as Mock));
      expect(order(mockTwoFactorService.enable as unknown as Mock)).toBeLessThan(order(mockAuthSessions.start));
    });

    it('refuses a stale challenge before it enables anything or issues a session', async () => {
      // A password reset between the two steps leaves the challenge minted against the old hash.
      mockAuthRepository.lockUser.mockResolvedValue({ passwordHash: 'another-hash', disabled: false });

      await expect(service.completeTwoFactorEnrollment(enrollment, '123456', SESSION_CLIENT))
        .rejects.toBeInstanceOf(AuthException);

      expect(mockTwoFactorChallenges.consume).not.toHaveBeenCalled();
      expect(mockTwoFactorService.enable).not.toHaveBeenCalled();
      expect(mockAuthSessions.start).not.toHaveBeenCalled();
    });

    it('refuses a disabled account before it enables anything', async () => {
      mockAuthRepository.lockUser.mockResolvedValue({ passwordHash: mockUser.passwordHash, disabled: true });

      await expect(service.completeTwoFactorEnrollment(enrollment, '123456', SESSION_CLIENT))
        .rejects.toBeInstanceOf(AuthException);

      expect(mockTwoFactorService.enable).not.toHaveBeenCalled();
      expect(mockAuthSessions.start).not.toHaveBeenCalled();
    });

    it('refuses a challenge that another request already spent', async () => {
      mockAuthRepository.lockUser.mockResolvedValue({ passwordHash: mockUser.passwordHash, disabled: false });
      mockTwoFactorChallenges.consume.mockResolvedValueOnce(false);

      await expect(service.completeTwoFactorEnrollment(enrollment, '123456', SESSION_CLIENT))
        .rejects.toBeInstanceOf(AuthException);

      expect(mockTwoFactorService.enable).not.toHaveBeenCalled();
      expect(mockAuthSessions.start).not.toHaveBeenCalled();
    });
  });
});

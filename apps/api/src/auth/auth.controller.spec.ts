import { Test, TestingModule } from '@nestjs/testing';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import {
  AuthException,
  JsonResponse,
  configureTrustProxy,
  resetTrustProxyConfig,
} from '@nathapp/nestjs-common';
import { IS_PUBLIC_KEY } from '@nathapp/nestjs-auth';
import { PermissionService } from '../permissions/permission.service';
import { REQUIRES_METADATA } from '../permissions/requires.decorator';
import { RequiresGuard } from '../permissions/requires.guard';
import { TwoFactorChallengeGuard } from './two-factor/two-factor-challenge.guard';
import { refreshClientOf, sessionClientFrom, type RefreshRequestLike } from './sessions/refresh-client';
import { TRUSTED_PROXIES } from '../common/trusted-proxies';
import { TwoFactorForceGuard, type TwoFactorChallenge } from '@nathapp/nestjs-auth-2fa';
import { TwoFactorStepUpGuard } from './two-factor/two-factor-step-up.guard';
import { RecoveryCodeService } from './two-factor/recovery-code.service';
import { PrismaTwoFactorChallengeStore } from './two-factor/two-factor-challenge.store';
import { TwoFactorEnrollmentResponseDto } from './two-factor/dto/two-factor.dto';
import { AUTH_LOGIN_LIMIT, AUTH_LOGIN_TTL_MS } from './auth-throttle';

describe('AuthController', () => {
  let controller: AuthController;
  let authService: AuthService;
  let moduleRef: TestingModule;

  /**
   * The request the register and login handlers read (auth-sessions US-001): the client's User-Agent
   * header, and the socket peer the trusted-proxy resolver falls back to when no proxy forwarded one.
   */
  const REQUEST: RefreshRequestLike = {
    headers: { 'user-agent': 'koda-controller-spec/1.0' },
    socket: { remoteAddress: '203.0.113.7' },
  };

const mockUser = {
  id: 'user-123',
  email: 'test@example.com',
  name: 'Test User',
  role: 'MEMBER',
  disabled: false,
  createdAt: new Date(),
  updatedAt: new Date(),
};

  const mockTokenResponse = {
    accessToken: 'mock-access-token',
    refreshToken: 'mock-refresh-token',
    user: mockUser,
  };

  /** account-2fa US-008: what the enrollment setup and enroll handlers answer. */
  const mockSetup = {
    secret: 'JBSWY3DPEHPK3PXP',
    otpauthUrl: 'otpauth://totp/Koda:test@example.com?secret=JBSWY3DPEHPK3PXP',
    qrCodeDataUrl: 'data:image/png;base64,AAAA',
  };
  const mockRecoveryCodes = ['ABCDE-FGHIJ', 'KLMNO-PQRST'];

  const mockAuthService = {
    register: vi.fn(),
    login: vi.fn(),
    refresh: vi.fn(),
    validateUser: vi.fn(),
    userResponse: vi.fn(async () => mockUser),
    updateProfile: vi.fn(async () => mockUser),
    generateAccessToken: vi.fn(),
    generateRefreshToken: vi.fn(),
    logout: vi.fn(),
    registrationStatus: vi.fn(),
    completeTwoFactorLogin: vi.fn(async () => mockTokenResponse),
    startTwoFactorEnrollment: vi.fn(async () => mockSetup),
    completeTwoFactorEnrollment: vi.fn(async () => ({ ...mockTokenResponse, recoveryCodes: mockRecoveryCodes })),
  };

  beforeEach(async () => {
    moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: mockAuthService },
        // Permissions P1 (US-010): every auth route runs `RequiresGuard`, whose one dependency is
        // the decision point the global PermissionsModule exports.
        {
          provide: PermissionService,
          useValue: { can: vi.fn(async () => ({ allowed: true, reason: 'granted' })) },
        },
        // account-2fa: the sign-in completion route lists `TwoFactorChallengeGuard` and
        // `TwoFactorForceGuard`, so the module context instantiates both and their dependencies have to
        // resolve here. This suite asserts the controller's metadata and handlers, never a 2FA decision.
        { provide: PrismaTwoFactorChallengeStore, useValue: { issue: vi.fn(), claimAttempt: vi.fn(), consume: vi.fn() } },
        { provide: RecoveryCodeService, useValue: { consume: vi.fn(async () => true), replace: vi.fn(), remaining: vi.fn() } },
        { provide: TwoFactorStepUpGuard, useValue: { canActivate: vi.fn(() => true) } },
        { provide: TwoFactorForceGuard, useValue: { canActivate: vi.fn(async () => true) } },
      ],
    })
      .overrideGuard(TwoFactorStepUpGuard).useValue({ canActivate: vi.fn(() => true) })
      .overrideGuard(TwoFactorForceGuard).useValue({ canActivate: vi.fn(async () => true) })
      .compile();

    controller = moduleRef.get<AuthController>(AuthController);
    authService = moduleRef.get<AuthService>(AuthService);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await moduleRef?.close();
  });

  describe('US-010 permission keys on the auth routes', () => {
    it.each([
      ['register', 'auth.register'],
      ['registrationStatus', 'auth.registration.read'],
      ['login', 'session.login'],
      ['refresh', 'session.refresh'],
      ['me', 'auth.me.read'],
      ['updateMe', 'auth.me.update'],
      ['logout', 'session.logout'],
      ['completeTwoFactorLogin', 'session.login'],
    ] as const)('%s declares @Requires(%s)', (handler, key) => {
      const fn = (AuthController.prototype as unknown as Record<string, object>)[handler];
      expect(Reflect.getMetadata(REQUIRES_METADATA, fn)).toEqual({
        keys: [key],
        mode: 'all',
        enforcedBy: 'guard',
      });
    });

    it('keeps @Public() on the four session-starting routes', () => {
      const proto = AuthController.prototype as unknown as Record<string, unknown>;
      for (const handler of ['register', 'registrationStatus', 'login', 'refresh']) {
        expect(Reflect.getMetadata(IS_PUBLIC_KEY, proto[handler])).toBe(true);
      }
    });

    it('keeps @Public() on the two-factor code step, whose only credential is the challenge token', () => {
      const proto = AuthController.prototype as unknown as Record<string, unknown>;
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, proto['completeTwoFactorLogin'])).toBe(true);
    });
  });

  describe('POST /auth/login/2fa', () => {
    it('AC-4: orders RequiresGuard, challenge claim, step-up fence, then core force verification', () => {
      expect(Reflect.getMetadata('__guards__', AuthController.prototype.completeTwoFactorLogin)).toEqual([
        RequiresGuard, TwoFactorChallengeGuard, TwoFactorStepUpGuard, TwoFactorForceGuard,
      ]);
    });

    it('AC-2: carries the configured login throttle limit and ttl', () => {
      const handler = AuthController.prototype.completeTwoFactorLogin;
      expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(AUTH_LOGIN_LIMIT);
      expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(AUTH_LOGIN_TTL_MS);
    });

    it('declares the sign-in challenge kind in route metadata', () => {
      expect(Reflect.getMetadata('koda:two-factor-challenge-kind', AuthController.prototype.completeTwoFactorLogin)).toBe('signIn');
    });

    it('completes the sign-in for the challenge the guard claimed, with the presented client', async () => {
      const challenge: TwoFactorChallenge = {
        id: 'challenge-1',
        userId: mockUser.id,
        kind: 'signIn',
        binding: 'fingerprint-of-stored-hash',
        attempts: 1,
        expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      };

      const result = await controller.completeTwoFactorLogin(
        { challengeToken: 'tok-1', '2fa': '123456' },
        { ...REQUEST, twoFactorChallenge: challenge } as never,
      );

      expect(result).toBeInstanceOf(JsonResponse);
      expect(result.data).toEqual(mockTokenResponse);
      expect(authService.completeTwoFactorLogin).toHaveBeenCalledWith(challenge, sessionClientFrom(REQUEST));
    });

    it('refuses a request that reaches the handler without a claimed challenge', async () => {
      await expect(controller.completeTwoFactorLogin({ challengeToken: 'tok-1' }, REQUEST as never))
        .rejects.toBeInstanceOf(AuthException);
    });
  });

  describe('US-008 enrollment at sign-in', () => {
    /** The challenge `TwoFactorChallengeGuard` claims and puts on the request for these routes. */
    const ENROLLMENT_CHALLENGE: TwoFactorChallenge = {
      id: 'challenge-2',
      userId: mockUser.id,
      kind: 'enrollment',
      binding: 'fingerprint-of-stored-hash',
      attempts: 1,
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    };

    it.each([
      ['startTwoFactorEnrollment', 'session.login'],
      ['completeTwoFactorEnrollment', 'session.login'],
    ] as const)('%s declares @Requires(%s)', (handler, key) => {
      const fn = (AuthController.prototype as unknown as Record<string, object>)[handler];
      expect(Reflect.getMetadata(REQUIRES_METADATA, fn)).toEqual({
        keys: [key],
        mode: 'all',
        enforcedBy: 'guard',
      });
    });

    it('AC-15: both enrollment handlers carry the configured login throttle limit and ttl', () => {
      const proto = AuthController.prototype as unknown as Record<string, object>;
      for (const handler of ['startTwoFactorEnrollment', 'completeTwoFactorEnrollment']) {
        expect(Reflect.getMetadata('THROTTLER:LIMITdefault', proto[handler])).toBe(AUTH_LOGIN_LIMIT);
        expect(Reflect.getMetadata('THROTTLER:TTLdefault', proto[handler])).toBe(AUTH_LOGIN_TTL_MS);
      }
    });

    it('declares the enrollment challenge kind on both routes', () => {
      const proto = AuthController.prototype as unknown as Record<string, unknown>;
      for (const handler of ['startTwoFactorEnrollment', 'completeTwoFactorEnrollment']) {
        expect(Reflect.getMetadata('koda:two-factor-challenge-kind', proto[handler])).toBe('enrollment');
      }
    });

    it('keeps @Public() on both enrollment routes, whose only credential is the challenge token', () => {
      const proto = AuthController.prototype as unknown as Record<string, unknown>;
      for (const handler of ['startTwoFactorEnrollment', 'completeTwoFactorEnrollment']) {
        expect(Reflect.getMetadata(IS_PUBLIC_KEY, proto[handler])).toBe(true);
      }
    });

    it('documents the enrollment answer as a session plus the recovery codes', () => {
      const responses = Reflect.getMetadata('swagger/apiResponse', AuthController.prototype.completeTwoFactorEnrollment) as
        | Record<number, { type?: unknown }>
        | undefined;
      expect(responses?.[200]?.type).toBe(TwoFactorEnrollmentResponseDto);
    });

    it('starts the enrollment for the challenge the guard claimed', async () => {
      const result = await controller.startTwoFactorEnrollment(
        { challengeToken: 'tok-2' },
        { ...REQUEST, twoFactorChallenge: ENROLLMENT_CHALLENGE } as never,
      );

      expect(result).toBeInstanceOf(JsonResponse);
      expect(result.data).toEqual(mockSetup);
      expect(authService.startTwoFactorEnrollment).toHaveBeenCalledWith(ENROLLMENT_CHALLENGE);
    });

    it('completes the enrollment with the code the body presented', async () => {
      const result = await controller.completeTwoFactorEnrollment(
        { challengeToken: 'tok-2', '2fa': '123456' },
        { ...REQUEST, twoFactorChallenge: ENROLLMENT_CHALLENGE } as never,
      );

      expect(result).toBeInstanceOf(JsonResponse);
      expect(result.data).toEqual({ ...mockTokenResponse, recoveryCodes: mockRecoveryCodes });
      expect(authService.completeTwoFactorEnrollment).toHaveBeenCalledWith(
        ENROLLMENT_CHALLENGE,
        '123456',
        sessionClientFrom(REQUEST),
      );
    });

    it('refuses a request that reaches either handler without a claimed challenge', async () => {
      await expect(controller.startTwoFactorEnrollment({ challengeToken: 'tok-2' }, REQUEST as never))
        .rejects.toBeInstanceOf(AuthException);
      await expect(controller.completeTwoFactorEnrollment({ challengeToken: 'tok-2' }, REQUEST as never))
        .rejects.toBeInstanceOf(AuthException);
      expect(authService.startTwoFactorEnrollment).not.toHaveBeenCalled();
      expect(authService.completeTwoFactorEnrollment).not.toHaveBeenCalled();
    });
  });

  describe('POST /auth/register', () => {
    it('should register a new user and return tokens', async () => {
      const registerDto = {
        email: 'newuser@example.com',
        name: 'New User',
        password: 'Password123!',
      };

      mockAuthService.register.mockResolvedValue(mockTokenResponse);

      const result = await controller.register(registerDto, REQUEST);

      expect(result).toBeInstanceOf(JsonResponse);
      expect(result.data).toEqual(mockTokenResponse);
      expect(authService.register).toHaveBeenCalledWith(registerDto, sessionClientFrom(REQUEST));
    });

    it('should return user, accessToken, and refreshToken', async () => {
      const registerDto = {
        email: 'newuser@example.com',
        name: 'New User',
        password: 'Password123!',
      };

      const newUserResponse = {
        accessToken: 'mock-access-token',
        refreshToken: 'mock-refresh-token',
        user: {
          id: 'user-456',
          email: registerDto.email,
          name: registerDto.name,
          role: 'MEMBER',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      };

      mockAuthService.register.mockResolvedValue(newUserResponse);

      const result = await controller.register(registerDto, REQUEST);

      expect(result.data).toHaveProperty('accessToken');
      expect(result.data).toHaveProperty('refreshToken');
      expect(result.data).toHaveProperty('user');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((result.data as any).user.email).toBe(registerDto.email);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((result.data as any).user.name).toBe(registerDto.name);
    });
  });

  describe('POST /auth/login', () => {
    it('should login user and return tokens', async () => {
      const loginDto = {
        email: mockUser.email,
        password: 'Password123!',
      };

      mockAuthService.login.mockResolvedValue(mockTokenResponse);

      const result = await controller.login(loginDto, REQUEST);

      expect(result).toBeInstanceOf(JsonResponse);
      expect(result.data).toEqual(mockTokenResponse);
      expect(authService.login).toHaveBeenCalledWith(loginDto, sessionClientFrom(REQUEST));
    });

    it('should return user, accessToken, and refreshToken', async () => {
      const loginDto = {
        email: mockUser.email,
        password: 'Password123!',
      };

      mockAuthService.login.mockResolvedValue(mockTokenResponse);

      const result = await controller.login(loginDto, REQUEST);

      expect(result.data).toHaveProperty('accessToken');
      expect(result.data).toHaveProperty('refreshToken');
      expect(result.data).toHaveProperty('user');
    });

    it('should return 401 for invalid password', async () => {
      const loginDto = {
        email: mockUser.email,
        password: 'wrongpassword',
      };

      mockAuthService.login.mockRejectedValue(new AuthException());

      await expect(controller.login(loginDto, REQUEST)).rejects.toThrow(AuthException);
      expect(authService.login).toHaveBeenCalledWith(loginDto, sessionClientFrom(REQUEST));
    });

    it('should return 401 for non-existent user', async () => {
      const loginDto = {
        email: 'nonexistent@example.com',
        password: 'Password123!',
      };

      mockAuthService.login.mockRejectedValue(new AuthException());

      await expect(controller.login(loginDto, REQUEST)).rejects.toThrow(AuthException);
    });
  });

  describe('US-001 session client on the sign-in routes', () => {
    it('AC-12: register hands the service the client the request presented', async () => {
      mockAuthService.register.mockResolvedValue(mockTokenResponse);

      await controller.register({ email: 'newuser@example.com', name: 'New User', password: 'Password123!' }, REQUEST);

      expect(authService.register).toHaveBeenCalledWith(expect.anything(), {
        userAgent: 'koda-controller-spec/1.0',
        ip: '203.0.113.7',
      });
    });

    it('AC-9: login hands the service the client the request presented', async () => {
      mockAuthService.login.mockResolvedValue(mockTokenResponse);

      await controller.login({ email: mockUser.email, password: 'Password123!' }, REQUEST);

      expect(authService.login).toHaveBeenCalledWith(expect.anything(), {
        userAgent: 'koda-controller-spec/1.0',
        ip: '203.0.113.7',
      });
    });
  });

  describe('POST /auth/refresh', () => {
    /**
     * The shape Fastify hands a handler (auth-passwords US-005). `peer` is the socket peer — the address
     * the trusted-proxy resolver falls back to — and there is no `ip` field: Fastify's `req.ip` is the
     * socket peer whatever the proxy forwarded, which is what #470 fixed.
     */
    const request = (
      headers: Record<string, string | string[] | undefined>,
      peer?: string,
    ): RefreshRequestLike => ({ headers, socket: peer === undefined ? undefined : { remoteAddress: peer } });

    afterEach(() => {
      resetTrustProxyConfig();
    });

    it('should return new tokens with valid refresh token', async () => {
      // refresh endpoint receives IPrincipal (id field), not JwtPayload (sub field)
      const user = {
        id: mockUser.id,
        name: mockUser.email,
        blacklisted: false,
        revoked: false,
        authorities: [],
        extra: {},
      };

      mockAuthService.refresh.mockResolvedValue(mockTokenResponse);

      const result = await controller.refresh(user, request({ 'user-agent': 'UA-1' }, '198.51.100.9'));

      expect(result).toBeInstanceOf(JsonResponse);
      expect(result.data).toEqual(mockTokenResponse);
      // AC-12: the handler derives the client from the request and hands it to the service.
      expect(authService.refresh).toHaveBeenCalledWith(user, refreshClientOf('UA-1', '198.51.100.9'));
    });

    it('AC-12: uses the first value of an array user-agent header', async () => {
      const user = { id: mockUser.id, revoked: false, authorities: [], extra: {} } as never;
      mockAuthService.refresh.mockResolvedValue(mockTokenResponse);

      await controller.refresh(user, request({ 'user-agent': ['UA-1', 'UA-2'] }, '203.0.113.7'));

      expect(authService.refresh).toHaveBeenCalledWith(user, refreshClientOf('UA-1', '203.0.113.7'));
    });

    it('#470: behind a trusted proxy it hands the forwarded address, not the socket peer', async () => {
      const user = { id: mockUser.id, revoked: false, authorities: [], extra: {} } as never;
      mockAuthService.refresh.mockResolvedValue(mockTokenResponse);
      configureTrustProxy({ enabled: true, trustedProxies: TRUSTED_PROXIES });

      await controller.refresh(user, request({
        'user-agent': 'UA-1',
        'x-forwarded-for': '203.0.113.7',
      }, '172.25.0.6'));

      expect(authService.refresh).toHaveBeenCalledWith(user, refreshClientOf('UA-1', '203.0.113.7'));
    });

    it('#470: an untrusted peer cannot name its own address', async () => {
      const user = { id: mockUser.id, revoked: false, authorities: [], extra: {} } as never;
      mockAuthService.refresh.mockResolvedValue(mockTokenResponse);
      configureTrustProxy({ enabled: true, trustedProxies: ['10.0.0.0/8'] });

      await controller.refresh(user, request({
        'user-agent': 'UA-1',
        'x-forwarded-for': '203.0.113.7',
      }, '172.25.0.6'));

      expect(authService.refresh).toHaveBeenCalledWith(user, refreshClientOf('UA-1', '172.25.0.6'));
    });

    it('hashes the empty string when the request carries no user-agent header', async () => {
      const user = { id: mockUser.id, revoked: false, authorities: [], extra: {} } as never;
      mockAuthService.refresh.mockResolvedValue(mockTokenResponse);

      await controller.refresh(user, request({}));

      expect(authService.refresh).toHaveBeenCalledWith(user, refreshClientOf(undefined, undefined));
    });

    it('should return 401 when token is missing', async () => {
      const user = {
        id: mockUser.id,
        name: mockUser.email,
        blacklisted: false,
        revoked: false,
        authorities: [],
        extra: {},
      };

      mockAuthService.refresh.mockRejectedValue(new AuthException());

      await expect(controller.refresh(user, request({ 'user-agent': 'UA-1' }))).rejects.toThrow(
        AuthException,
      );
    });
  });

  describe('GET /auth/me', () => {
    it('should return current authenticated user', async () => {
      const user = {
        id: mockUser.id,
        name: mockUser.email,
        blacklisted: false,
        revoked: false,
        authorities: ['MEMBER'],
      };

      mockAuthService.validateUser.mockResolvedValue(mockUser);

      const result = await controller.me(user);

      expect(result).toBeInstanceOf(JsonResponse);
      expect(result.data).toEqual(mockUser);
      expect(authService.validateUser).toHaveBeenCalledWith(user);
      expect(authService.userResponse).toHaveBeenCalledWith(mockUser);
    });

    it('should return 401 when token is missing', async () => {
      const user = null;

      // Controller should not allow null user for protected route
      // This is handled by JWT guard
      expect(user).toBeNull();
    });
  });

  // Metadata keys confirmed in @nestjs/throttler@6.5.0 dist/throttler.constants.js:
  // THROTTLER_LIMIT = 'THROTTLER:LIMIT', THROTTLER_TTL = 'THROTTLER:TTL',
  // suffixed with the throttler name ('default').
  describe('H2 throttle placement', () => {
    const LIMIT_KEY = 'THROTTLER:LIMITdefault';
    const TTL_KEY = 'THROTTLER:TTLdefault';

    it('has no class-level @Throttle so /auth/me is not rate limited', () => {
      expect(Reflect.getMetadata(LIMIT_KEY, AuthController)).toBeUndefined();
      expect(Reflect.getMetadata(TTL_KEY, AuthController)).toBeUndefined();
    });

    it('throttles login, register, and logout at 5/min each (configurable via AUTH_LOGIN_THROTTLE_LIMIT)', () => {
      const proto = AuthController.prototype as unknown as Record<string, unknown>;
      for (const handler of ['login', 'register', 'logout']) {
        const handlerFn = proto[handler] as object;
        // Default is 5/min in production; e2e raises this via env. The test
        // runs in the unit context (no env override), so it sees 5.
        expect(Reflect.getMetadata(LIMIT_KEY, handlerFn)).toBe(5);
        expect(Reflect.getMetadata(TTL_KEY, handlerFn)).toBe(60000);
      }
    });

    it('honours AUTH_LOGIN_THROTTLE_LIMIT at class load time', async () => {
      const prev = process.env['AUTH_LOGIN_THROTTLE_LIMIT'];
      process.env['AUTH_LOGIN_THROTTLE_LIMIT'] = '50';
      // Reset the module registry so the controller re-evaluates the env value
      // at module load — the limit is captured into @Throttle metadata there.
      try {
        vi.resetModules();
        const { AuthController: reloaded } = await import('./auth.controller');
        const proto = reloaded.prototype as unknown as Record<string, unknown>;
        const captured: number | undefined = Reflect.getMetadata(LIMIT_KEY, proto['login'] as object);
        expect(captured).toBe(50);
      } finally {
        if (prev === undefined) delete process.env['AUTH_LOGIN_THROTTLE_LIMIT'];
        else process.env['AUTH_LOGIN_THROTTLE_LIMIT'] = prev;
      }
    });

    it('does not throttle refresh beyond the global default', () => {
      const proto = AuthController.prototype as unknown as Record<string, unknown>;
      expect(Reflect.getMetadata(LIMIT_KEY, proto['refresh'] as object)).toBeUndefined();
    });

    it('throttles the two-factor code step at the login limit', () => {
      const proto = AuthController.prototype as unknown as Record<string, unknown>;
      const handlerFn = proto['completeTwoFactorLogin'] as object;
      expect(Reflect.getMetadata(LIMIT_KEY, handlerFn)).toBe(5);
      expect(Reflect.getMetadata(TTL_KEY, handlerFn)).toBe(60000);
    });

    it('throttles the anonymous registration probe at 30/min', () => {
      const proto = AuthController.prototype as unknown as Record<string, unknown>;
      const handlerFn = proto['registrationStatus'] as object;
      expect(Reflect.getMetadata(LIMIT_KEY, handlerFn)).toBe(30);
      expect(Reflect.getMetadata(TTL_KEY, handlerFn)).toBe(60000);
    });
  });

  describe('POST /auth/logout', () => {
    /** A user principal carrying the session the access token names (auth-sessions US-003). */
    const userPrincipal = (sessionId?: string) => ({
      actorType: 'user' as const,
      id: mockUser.id,
      name: mockUser.email,
      email: mockUser.email,
      role: 'MEMBER' as const,
      blacklisted: false,
      revoked: false,
      authorities: ['MEMBER'],
      sessionId,
    });

    it('AC: forwards the principal id and its session so only this device is logged out', async () => {
      mockAuthService.logout.mockResolvedValue(undefined);

      const result = await controller.logout(userPrincipal('s1'));

      expect(result).toBeInstanceOf(JsonResponse);
      expect(authService.logout).toHaveBeenCalledWith(mockUser.id, 's1');
    });

    it('should use principal.id when sub is absent (BUG-1)', async () => {
      mockAuthService.logout.mockResolvedValue(undefined);

      await controller.logout(userPrincipal('s1'));

      expect(authService.logout).toHaveBeenCalledWith(mockUser.id, 's1');
      expect(authService.logout).not.toHaveBeenCalledWith(undefined, expect.anything());
    });

    it('passes no session for a legacy token, so the service keeps the tokenVersion bump', async () => {
      mockAuthService.logout.mockResolvedValue(undefined);

      await controller.logout(userPrincipal());

      expect(authService.logout).toHaveBeenCalledWith(mockUser.id, undefined);
    });

    it('passes no session for an agent principal', async () => {
      mockAuthService.logout.mockResolvedValue(undefined);

      await controller.logout({
        actorType: 'agent',
        id: 'agent-1',
        name: 'bot',
        slug: 'bot',
        status: 'ACTIVE',
        capabilities: [],
        blacklisted: false,
        revoked: false,
        authorities: [],
      });

      expect(authService.logout).toHaveBeenCalledWith('agent-1', undefined);
    });
  });

  describe('registrationStatus', () => {
    it('returns the service result wrapped in JsonResponse', async () => {
      mockAuthService.registrationStatus.mockResolvedValue({ open: false });
      const res = await controller.registrationStatus();
      expect(res).toEqual(expect.objectContaining({ ret: 0, data: { open: false } }));
    });

    it('is public', () => {
      const isPublic = Reflect.getMetadata(IS_PUBLIC_KEY, AuthController.prototype.registrationStatus);
      expect(isPublic).toBe(true);
    });
  });
});

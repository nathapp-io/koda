import type { Mocked } from 'vitest';
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '@nathapp/nestjs-auth';
import { AppException, AuthException, ForbiddenAppException } from '@nathapp/nestjs-common';
import { AUTH_CFG, IAuthConfig } from '../../config/auth.config';
import { CombinedAuthGuard } from './combined-auth.guard';
import { RUNNER_ROUTE_KEY, RUNNER_USER_FORBIDDEN_KEY } from './runner-route.decorator';
import type { PrismaAuthRepository } from '../prisma-auth.repository';
import type { AgentAuthProvider } from '../agent-auth.provider';

function makeReflector(isPublic = false, isRunnerRoute = false, refusesUsers = false): Mocked<Reflector> {
  return {
    getAllAndOverride: vi.fn((key: string) => (key === IS_PUBLIC_KEY ? isPublic : key === RUNNER_ROUTE_KEY ? isRunnerRoute : key === RUNNER_USER_FORBIDDEN_KEY ? refusesUsers : undefined)),
  } as unknown as Mocked<Reflector>;
}

function makeAuthRepo(agent: unknown = null, runner: unknown = null): Mocked<PrismaAuthRepository> {
  return {
    findAgentByKeyHash: vi.fn().mockResolvedValue(agent),
    findRunnerByKeyHash: vi.fn().mockResolvedValue(runner),
    // US-001: an authenticated agent records its last use; the DB predicate is the repository's job.
    touchAgentLastUsed: vi.fn().mockResolvedValue(undefined),
  } as unknown as Mocked<PrismaAuthRepository>;
}

function makeConfig(apiKeySecret: string | undefined = 'super-secret'): IAuthConfig {
  return {
    apiKeySecret,
    jwtSecret: undefined,
    jwtExpiresIn: '15m',
    jwtRefreshSecret: undefined,
    jwtRefreshExpiresIn: '7d',
    registrationEnabled: false,
  };
}

function makeAgentAuthProvider(principal = { actorType: 'agent', id: 'agent-1' }): Mocked<AgentAuthProvider> {
  return {
    buildPrincipal: vi.fn().mockResolvedValue(principal),
  } as unknown as Mocked<AgentAuthProvider>;
}

function buildRequest(authHeader: string): Record<string, unknown> {
  return {
    headers: { authorization: authHeader },
    user: undefined,
  };
}

function buildContext(request: Record<string, unknown>, isPublic = false): ExecutionContext {
  const handler = function myHandler() {};
  const clazz = class MyController {};
  return {
    getHandler: () => handler,
    getClass: () => clazz,
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as unknown as ExecutionContext;
}

describe('CombinedAuthGuard', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  describe('public routes', () => {
    it('returns true for routes marked @Public()', async () => {
      const reflector = makeReflector(true);
      const guard = new CombinedAuthGuard(
        reflector,
        makeAuthRepo(),
        makeConfig(),
        makeAgentAuthProvider(),
      );

      const ctx = buildContext(buildRequest(''));
      reflector.getAllAndOverride.mockReturnValue(true);

      const result = await guard.canActivate(ctx);

      expect(result).toBe(true);
      expect(reflector.getAllAndOverride).toHaveBeenCalledWith(IS_PUBLIC_KEY, expect.any(Array));
    });
  });

  describe('API key authentication', () => {
    it('returns true when a valid non-JWT Bearer token matches an active agent', async () => {
      const mockAgent = { id: 'agent-1', slug: 'bot', status: 'ACTIVE', apiKeyHash: 'somehash' };
      const authRepo = makeAuthRepo(mockAgent);
      const agentAuth = makeAgentAuthProvider();
      const reflector = makeReflector(false);

      const guard = new CombinedAuthGuard(reflector, authRepo, makeConfig(), agentAuth);

      // Patch super.canActivate so it doesn't actually run JWT logic
      vi.spyOn(Object.getPrototypeOf(Object.getPrototypeOf(guard)), 'canActivate').mockResolvedValue(true);

      const request = buildRequest('Bearer not-a-jwt-token');
      const ctx = buildContext(request);

      const result = await guard.canActivate(ctx);

      expect(result).toBe(true);
      expect(agentAuth.buildPrincipal).toHaveBeenCalledWith(mockAgent);
      expect(request['user']).toBeDefined();
    });

    it('skips API key path for JWT-shaped tokens (3 dots)', async () => {
      const authRepo = makeAuthRepo(null);
      const reflector = makeReflector(false);
      const guard = new CombinedAuthGuard(reflector, authRepo, makeConfig(), makeAgentAuthProvider());

      const jwtToken = 'header.payload.signature';

      // Mock the parent JWT canActivate to return true to avoid real JWT validation
      vi.spyOn(Object.getPrototypeOf(Object.getPrototypeOf(guard)), 'canActivate').mockResolvedValue(true);

      const request = buildRequest(`Bearer ${jwtToken}`);
      const ctx = buildContext(request);

      await guard.canActivate(ctx);

      // Agent lookup should not have been called for a JWT-shaped token
      expect(authRepo.findAgentByKeyHash).not.toHaveBeenCalled();
    });

    it('returns false for API key when agent has OFFLINE status', async () => {
      const offlineAgent = { id: 'agent-2', slug: 'bot', status: 'OFFLINE', apiKeyHash: 'hash' };
      const authRepo = makeAuthRepo(offlineAgent);
      const reflector = makeReflector(false);
      const guard = new CombinedAuthGuard(reflector, authRepo, makeConfig(), makeAgentAuthProvider());

      // Falls back to JWT after API key fails
      vi.spyOn(Object.getPrototypeOf(Object.getPrototypeOf(guard)), 'canActivate').mockResolvedValue(true);

      const request = buildRequest('Bearer not-a-jwt');
      const ctx = buildContext(request);

      await guard.canActivate(ctx);

      // user should NOT have been set by agent auth (because OFFLINE)
      // The JWT fallback ran instead (mocked to true)
      expect(request['user']).toBeUndefined();
    });

    it('falls back to JWT when no agent found for key', async () => {
      const authRepo = makeAuthRepo(null);
      const reflector = makeReflector(false);
      const guard = new CombinedAuthGuard(reflector, authRepo, makeConfig(), makeAgentAuthProvider());

      const jwtCanActivate = vi
        .spyOn(Object.getPrototypeOf(Object.getPrototypeOf(guard)), 'canActivate')
        .mockResolvedValue(true);

      const ctx = buildContext(buildRequest('Bearer not-a-jwt'));

      const result = await guard.canActivate(ctx);

      expect(result).toBe(true);
      expect(jwtCanActivate).toHaveBeenCalled();
    });

    it('returns false for empty Bearer token', async () => {
      const authRepo = makeAuthRepo(null);
      const reflector = makeReflector(false);
      const guard = new CombinedAuthGuard(reflector, authRepo, makeConfig(), makeAgentAuthProvider());

      vi.spyOn(Object.getPrototypeOf(Object.getPrototypeOf(guard)), 'canActivate').mockResolvedValue(true);

      const request = buildRequest('Bearer ');
      const ctx = buildContext(request);

      await guard.canActivate(ctx);

      // Empty key should skip API key check and go to JWT
      expect(authRepo.findAgentByKeyHash).not.toHaveBeenCalled();
    });

    it('falls back to JWT when apiKeySecret is not configured', async () => {
      const config = makeConfig(undefined);
      const authRepo = makeAuthRepo();
      const reflector = makeReflector(false);
      const guard = new CombinedAuthGuard(reflector, authRepo, config, makeAgentAuthProvider());

      const jwtCanActivate = vi
        .spyOn(Object.getPrototypeOf(Object.getPrototypeOf(guard)), 'canActivate')
        .mockResolvedValue(true);

      const ctx = buildContext(buildRequest('Bearer somekey'));

      await guard.canActivate(ctx);

      expect(jwtCanActivate).toHaveBeenCalled();
    });
  });

  describe('paused agents and last-used recording (US-001)', () => {
    const agentRow = (overrides: Record<string, unknown> = {}) => ({
      id: 'agent-1',
      slug: 'bot',
      status: 'ACTIVE',
      apiKeyHash: 'somehash',
      lastUsedAt: null as Date | null,
      ...overrides,
    });

    const superSpy = (guard: CombinedAuthGuard) =>
      vi.spyOn(Object.getPrototypeOf(Object.getPrototypeOf(guard)), 'canActivate').mockResolvedValue(true);

    it('AC-7: throws an AppException 403 auth.agentPaused for a paused agent key', async () => {
      const authRepo = makeAuthRepo(agentRow({ status: 'PAUSED' }));
      const agentAuth = makeAgentAuthProvider();
      const guard = new CombinedAuthGuard(makeReflector(false), authRepo, makeConfig(), agentAuth);
      superSpy(guard);
      const request = buildRequest('Bearer not-a-jwt-token');

      const caught = await guard.canActivate(buildContext(request)).catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(AppException);
      expect((caught as AppException).getStatus()).toBe(403);
      expect((caught as AppException).prefix).toBe('auth.agentPaused');
      // No principal is built, so nothing downstream can read a paused agent as signed in.
      expect(request['user']).toBeUndefined();
      expect(agentAuth.buildPrincipal).not.toHaveBeenCalled();
    });

    it('AC-8: does not record last used for a paused agent key', async () => {
      const authRepo = makeAuthRepo(agentRow({ status: 'PAUSED' }));
      const guard = new CombinedAuthGuard(makeReflector(false), authRepo, makeConfig(), makeAgentAuthProvider());
      superSpy(guard);

      await expect(guard.canActivate(buildContext(buildRequest('Bearer not-a-jwt')))).rejects.toBeInstanceOf(AppException);

      expect(authRepo.touchAgentLastUsed).not.toHaveBeenCalled();
    });

    it('AC-9: does not fall back to JWT for a paused agent key', async () => {
      const authRepo = makeAuthRepo(agentRow({ status: 'PAUSED' }));
      const guard = new CombinedAuthGuard(makeReflector(false), authRepo, makeConfig(), makeAgentAuthProvider());
      const jwt = superSpy(guard);

      await expect(guard.canActivate(buildContext(buildRequest('Bearer not-a-jwt')))).rejects.toBeInstanceOf(AppException);

      expect(jwt).not.toHaveBeenCalled();
    });

    it('AC-10: does not record last used for an OFFLINE agent key', async () => {
      const authRepo = makeAuthRepo(agentRow({ status: 'OFFLINE' }));
      const guard = new CombinedAuthGuard(makeReflector(false), authRepo, makeConfig(), makeAgentAuthProvider());
      const jwt = superSpy(guard);

      await expect(guard.canActivate(buildContext(buildRequest('Bearer not-a-jwt')))).resolves.toBe(true);

      expect(authRepo.touchAgentLastUsed).not.toHaveBeenCalled();
      expect(jwt).toHaveBeenCalled();
    });

    it('AC-11: records last used with the agent id and a Date when the agent never signed in', async () => {
      const authRepo = makeAuthRepo(agentRow({ lastUsedAt: null }));
      const guard = new CombinedAuthGuard(makeReflector(false), authRepo, makeConfig(), makeAgentAuthProvider());
      superSpy(guard);

      await expect(guard.canActivate(buildContext(buildRequest('Bearer not-a-jwt')))).resolves.toBe(true);

      expect(authRepo.touchAgentLastUsed).toHaveBeenCalledExactlyOnceWith('agent-1', expect.any(Date));
    });

    it('AC-12: leaves a recent last used alone', async () => {
      const authRepo = makeAuthRepo(agentRow({ lastUsedAt: new Date(Date.now() - 10_000) }));
      const guard = new CombinedAuthGuard(makeReflector(false), authRepo, makeConfig(), makeAgentAuthProvider());
      superSpy(guard);

      await expect(guard.canActivate(buildContext(buildRequest('Bearer not-a-jwt')))).resolves.toBe(true);

      expect(authRepo.touchAgentLastUsed).not.toHaveBeenCalled();
    });

    it('AC-13: still authenticates when recording last used fails', async () => {
      const authRepo = makeAuthRepo(agentRow({ lastUsedAt: null }));
      authRepo.touchAgentLastUsed.mockRejectedValueOnce(new Error('connection terminated unexpectedly'));
      const agentAuth = makeAgentAuthProvider();
      const guard = new CombinedAuthGuard(makeReflector(false), authRepo, makeConfig(), agentAuth);
      superSpy(guard);

      await expect(guard.canActivate(buildContext(buildRequest('Bearer not-a-jwt')))).resolves.toBe(true);

      // The write was attempted and rejected: the request authenticates anyway (fail-open).
      expect(authRepo.touchAgentLastUsed).toHaveBeenCalledExactlyOnceWith('agent-1', expect.any(Date));
      expect(agentAuth.buildPrincipal).toHaveBeenCalled();
    });

    it('records last used again once the interval has passed', async () => {
      const authRepo = makeAuthRepo(agentRow({ lastUsedAt: new Date(Date.now() - 61_000) }));
      const guard = new CombinedAuthGuard(makeReflector(false), authRepo, makeConfig(), makeAgentAuthProvider());
      superSpy(guard);

      await expect(guard.canActivate(buildContext(buildRequest('Bearer not-a-jwt')))).resolves.toBe(true);

      expect(authRepo.touchAgentLastUsed).toHaveBeenCalledExactlyOnceWith('agent-1', expect.any(Date));
    });
  });

  describe('API key lookup outage (review US-004)', () => {
    const outage = () => new Error('connection terminated unexpectedly');

    it('answers 503 auth.keyLookupUnavailable when findAgentByKeyHash rejects', async () => {
      const authRepo = makeAuthRepo(null);
      authRepo.findAgentByKeyHash.mockRejectedValueOnce(outage());
      const guard = new CombinedAuthGuard(makeReflector(false), authRepo, makeConfig(), makeAgentAuthProvider());

      const caught = await guard.canActivate(buildContext(buildRequest('Bearer not-a-jwt'))).catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(AppException);
      expect((caught as AppException).getStatus()).toBe(503);
      expect((caught as AppException).prefix).toBe('auth.keyLookupUnavailable');
      expect((caught as AppException).prefix?.startsWith('auth.keyLookupUnavailable')).toBe(true);
    });

    it('never calls the JWT path when findAgentByKeyHash rejects', async () => {
      const authRepo = makeAuthRepo(null);
      authRepo.findAgentByKeyHash.mockRejectedValueOnce(outage());
      const guard = new CombinedAuthGuard(makeReflector(false), authRepo, makeConfig(), makeAgentAuthProvider());
      const jwtCanActivate = vi
        .spyOn(Object.getPrototypeOf(Object.getPrototypeOf(guard)), 'canActivate')
        .mockResolvedValue(true);

      await expect(guard.canActivate(buildContext(buildRequest('Bearer not-a-jwt')))).rejects.toBeInstanceOf(AppException);

      expect(jwtCanActivate).not.toHaveBeenCalled();
    });

    it('still falls back to JWT when findAgentByKeyHash resolves null', async () => {
      const authRepo = makeAuthRepo(null);
      const guard = new CombinedAuthGuard(makeReflector(false), authRepo, makeConfig(), makeAgentAuthProvider());
      const jwtCanActivate = vi
        .spyOn(Object.getPrototypeOf(Object.getPrototypeOf(guard)), 'canActivate')
        .mockResolvedValue(true);

      await expect(guard.canActivate(buildContext(buildRequest('Bearer not-a-jwt')))).resolves.toBe(true);

      expect(authRepo.findAgentByKeyHash).toHaveBeenCalled();
      expect(jwtCanActivate).toHaveBeenCalled();
    });
  });

  describe('JWT fallback', () => {
    it('rethrows exceptions from JWT canActivate', async () => {
      const reflector = makeReflector(false);
      const guard = new CombinedAuthGuard(reflector, makeAuthRepo(null), makeConfig(), makeAgentAuthProvider());

      const jwtError = Object.assign(new Error('Unauthorized'), { status: 401 });
      vi
        .spyOn(Object.getPrototypeOf(Object.getPrototypeOf(guard)), 'canActivate')
        .mockRejectedValue(jwtError);

      const ctx = buildContext(buildRequest('Bearer not.a.jwt'));

      await expect(guard.canActivate(ctx)).rejects.toThrow('Unauthorized');
    });
  });

  describe('runner keys (fleet)', () => {
    const runnerRow = { id: 'run-1', name: 'mac-1', labels: ['darwin'], enabled: true, capacity: 3 };
    const superSpy = (guard: CombinedAuthGuard) =>
      vi.spyOn(Object.getPrototypeOf(Object.getPrototypeOf(guard)), 'canActivate').mockResolvedValue(true);

    it('authenticates a kr_ key on a runner route and sets the runner principal', async () => {
      const repo = makeAuthRepo(null, runnerRow);
      const guard = new CombinedAuthGuard(makeReflector(false, true), repo, makeConfig(), makeAgentAuthProvider());
      const jwt = superSpy(guard);
      const request = buildRequest('Bearer kr_' + 'a'.repeat(64));

      await expect(guard.canActivate(buildContext(request))).resolves.toBe(true);
      expect(request['user']).toEqual(expect.objectContaining({ actorType: 'runner', id: 'run-1', runnerName: 'mac-1', enabled: true, capacity: 3 }));
      expect(repo.findAgentByKeyHash).not.toHaveBeenCalled();
      expect(jwt).not.toHaveBeenCalled();
    });

    it('keeps a disabled runner authenticated (drain) and marks it', async () => {
      const guard = new CombinedAuthGuard(makeReflector(false, true), makeAuthRepo(null, { ...runnerRow, enabled: false }), makeConfig(), makeAgentAuthProvider());
      const request = buildRequest('Bearer kr_' + 'b'.repeat(64));
      await expect(guard.canActivate(buildContext(request))).resolves.toBe(true);
      expect(request['user']).toEqual(expect.objectContaining({ enabled: false, blacklisted: false }));
    });

    it('rejects an unknown kr_ key on a runner route with 401', async () => {
      const guard = new CombinedAuthGuard(makeReflector(false, true), makeAuthRepo(null, null), makeConfig(), makeAgentAuthProvider());
      await expect(guard.canActivate(buildContext(buildRequest('Bearer kr_nope')))).rejects.toBeInstanceOf(AuthException);
    });

    it('rejects a kr_ key on a non-runner route without an agent lookup or JWT fallback', async () => {
      const repo = makeAuthRepo({ id: 'agent-1', slug: 'bot', status: 'ACTIVE', apiKeyHash: 'x' }, runnerRow);
      const guard = new CombinedAuthGuard(makeReflector(false, false), repo, makeConfig(), makeAgentAuthProvider());
      const jwt = superSpy(guard);
      await expect(guard.canActivate(buildContext(buildRequest('Bearer kr_' + 'c'.repeat(64))))).rejects.toBeInstanceOf(AuthException);
      expect(repo.findAgentByKeyHash).not.toHaveBeenCalled();
      expect(repo.findRunnerByKeyHash).not.toHaveBeenCalled();
      expect(jwt).not.toHaveBeenCalled();
    });

    it.each([
      ['a JWT', 'Bearer aaa.bbb.ccc'],
      ['an agent key', 'Bearer ' + 'd'.repeat(64)],
      ['no credentials', ''],
    ])('rejects %s on a runner route with 401', async (_label, header) => {
      const repo = makeAuthRepo({ id: 'agent-1', slug: 'bot', status: 'ACTIVE', apiKeyHash: 'x' }, runnerRow);
      const guard = new CombinedAuthGuard(makeReflector(false, true), repo, makeConfig(), makeAgentAuthProvider());
      const jwt = superSpy(guard);
      await expect(guard.canActivate(buildContext(buildRequest(header)))).rejects.toBeInstanceOf(AuthException);
      expect(repo.findAgentByKeyHash).not.toHaveBeenCalled();
      expect(jwt).not.toHaveBeenCalled();
    });

    it('answers 403 to a human JWT on a route that declares @RunnerRouteRefusesUsers (US-009 AC-8)', async () => {
      const repo = makeAuthRepo({ id: 'agent-1', slug: 'bot', status: 'ACTIVE', apiKeyHash: 'x' }, runnerRow);
      const guard = new CombinedAuthGuard(makeReflector(false, true, true), repo, makeConfig(), makeAgentAuthProvider());
      const jwt = superSpy(guard);
      await expect(guard.canActivate(buildContext(buildRequest('Bearer aaa.bbb.ccc')))).rejects.toBeInstanceOf(ForbiddenAppException);
      expect(repo.findAgentByKeyHash).not.toHaveBeenCalled();
      expect(jwt).toHaveBeenCalledTimes(1);
    });

    it('keeps 401 on that route for absent credentials', async () => {
      const guard = new CombinedAuthGuard(makeReflector(false, true, true), makeAuthRepo(), makeConfig(), makeAgentAuthProvider());
      const jwt = superSpy(guard);
      await expect(guard.canActivate(buildContext(buildRequest('')))).rejects.toBeInstanceOf(AuthException);
      expect(jwt).not.toHaveBeenCalled();
    });

    it('fails closed on a kr_ key when API_KEY_SECRET is not configured', async () => {
      const guard = new CombinedAuthGuard(makeReflector(false, true), makeAuthRepo(null, runnerRow), makeConfig(''), makeAgentAuthProvider());
      await expect(guard.canActivate(buildContext(buildRequest('Bearer kr_' + 'e'.repeat(64))))).rejects.toBeInstanceOf(AuthException);
    });

    it('still allows public routes marked as runner routes (enroll)', async () => {
      const guard = new CombinedAuthGuard(makeReflector(true, true), makeAuthRepo(), makeConfig(), makeAgentAuthProvider());
      await expect(guard.canActivate(buildContext(buildRequest('')))).resolves.toBe(true);
    });
  });
});

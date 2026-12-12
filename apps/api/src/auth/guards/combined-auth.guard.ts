import { ExecutionContext, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY, JwtAuthGuard } from '@nathapp/nestjs-auth';
import { AppException, AuthException, ForbiddenAppException } from '@nathapp/nestjs-common';
import { createHmac } from 'crypto';
import { AgentAuthProvider } from '../agent-auth.provider';
import { PrismaAuthRepository } from '../prisma-auth.repository';
import { AGENT_LAST_USED_WRITE_INTERVAL_MS } from '../agent-last-used';
import { runWithActionContext } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { AUTH_CFG, IAuthConfig } from '../../config/auth.config';
import { RUNNER_KEY_PREFIX, RUNNER_ROUTE_KEY, RUNNER_USER_FORBIDDEN_KEY } from './runner-route.decorator';
import type { RunnerDomain } from '../domain/auth.domain';
import type { RunnerPrincipal } from '../principal/koda-principal.types';

@Injectable()
export class CombinedAuthGuard extends JwtAuthGuard {
  private readonly combinedLogger = new Logger(CombinedAuthGuard.name);

  constructor(
    private readonly myReflector: Reflector,
    private readonly authRepo: PrismaAuthRepository,
    @Inject(AUTH_CFG) private readonly authConfig: IAuthConfig,
    private readonly agentAuthProvider: AgentAuthProvider,
  ) {
    super(myReflector);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const handler = context.getHandler();
    const clazz = context.getClass();

    const isPublic = this.myReflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [handler, clazz]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<Record<string, unknown>>();
    this.combinedLogger.debug(`canActivate: handler=${handler.name}, class=${clazz.name}`);

    // Fleet runner isolation (spec §1): fail closed in both directions, never fall back.
    const isRunnerRoute = this.myReflector.getAllAndOverride<boolean>(RUNNER_ROUTE_KEY, [handler, clazz]) === true;
    const bearer = this.bearerToken(request);
    if (bearer.startsWith(RUNNER_KEY_PREFIX)) {
      if (!isRunnerRoute) throw new AuthException({}, 'fleet.runnerAuth');
      request['user'] = await this.authenticateRunner(bearer);
      return true;
    }
    if (isRunnerRoute) {
      // A non-runner credential cannot enter the runner API: 401 `fleet.runnerAuth`, fail closed. A route that
      // declares `@RunnerRouteRefusesUsers()` answers 403 instead once the JWT proves a known human principal
      // (thread-images US-009 AC-8); absent or invalid credentials keep the 401 there too.
      const refusesUsers = this.myReflector.getAllAndOverride<boolean>(RUNNER_USER_FORBIDDEN_KEY, [handler, clazz]) === true;
      if (refusesUsers && bearer.split('.').length === 3) {
        await super.canActivate(context);
        throw new ForbiddenAppException({}, 'fleet.runnerAuth');
      }
      throw new AuthException({}, 'fleet.runnerAuth');
    }

    // Try API Key first (deterministic: no JWT structure = potential API key)
    let apiKeyResult: boolean | 'paused' = false;
    try {
      apiKeyResult = await this.tryApiKey(context);
      this.combinedLogger.debug(`tryApiKey result: ${apiKeyResult}`);
      // Only `true` is an authenticated agent here; `'paused'` is answered below, after the catch that
      // turns a lookup throw into the 503 — a paused key must never be the reason a request is retried.
      if (apiKeyResult === true) {
        const userId = (request['user'] as { id?: string } | undefined)?.id ?? 'unknown';
        this.combinedLogger.debug(`API key auth succeeded, userId=${userId}`);
        return true;
      }
    } catch (e: unknown) {
      const error = e instanceof Error ? e.message : String(e);
      this.combinedLogger.error(`API key error: ${error}`);
      // Review US-004: only a lookup failure lands here. A key that matches no agent, an OFFLINE agent and
      // a JWT-shaped bearer all return false above. Answer 503 rather than falling through to a JWT 401 so an
      // agent whose key is valid does not read a database blip as "your key was revoked".
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        {},
        'auth.keyLookupUnavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    // US-001: a paused agent is refused here, before a principal exists and before the JWT fallback, so a
    // key whose agent an admin paused can never reach a route.
    if (apiKeyResult === 'paused') {
      throw new AppException(HttpStatus.FORBIDDEN, {}, 'auth.agentPaused', HttpStatus.FORBIDDEN);
    }

    // Fall back to JWT
    this.combinedLogger.debug('Falling back to JWT auth...');
    try {
      const result = await super.canActivate(context);
      this.combinedLogger.debug(`JWT canActivate result: ${result}, req.user set: ${request['user'] !== undefined}`);
      return result as boolean;
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error(String(error));
      const status = (error as Record<string, unknown>)?.status ?? 'unknown';
      this.combinedLogger.debug(`JWT auth threw: ${err.message} (status: ${status})`);
      // Re-throw so the original 401/403 exception propagates correctly
      throw error;
    }
  }

  private async tryApiKey(context: ExecutionContext): Promise<boolean | 'paused'> {
    const request = context.switchToHttp().getRequest<Record<string, unknown>>();
    const rawKey = this.bearerToken(request);
    if (!rawKey) return false;

    // JWTs always have exactly 3 dot-separated parts; skip them
    if (rawKey.split('.').length === 3) return false;

    const secret = this.authConfig.apiKeySecret;
    if (!secret) {
      this.combinedLogger.error('auth.apiKeySecret not configured');
      return false;
    }

    const keyHash = createHmac('sha256', secret).update(rawKey).digest('hex');

    const agent = await this.authRepo.findAgentByKeyHash(keyHash);

    if (!agent) return false;
    // OFFLINE means decommissioned — no longer allowed to authenticate, so the request falls back to the
    // JWT path and answers 401.
    if (agent.status === 'OFFLINE') return false;
    // PAUSED is a deliberate admin stop, not a decommission: answer 403 `auth.agentPaused` and build no
    // principal (US-001). No last-used write either — a refused request is not a use.
    if (agent.status === 'PAUSED') return 'paused';

    const now = new Date();
    const lastUsedAt = agent.lastUsedAt ?? null;
    if (lastUsedAt === null || now.getTime() - lastUsedAt.getTime() >= AGENT_LAST_USED_WRITE_INTERVAL_MS) {
      try {
        // A guard write precedes the request interceptor, so it has no action context of its own and the
        // Prisma client would refuse it: open the anonymous public-route context explicitly, as the 2FA
        // challenge guard does, and mark the row update as bookkeeping.
        await runWithActionContext(
          { actor: { type: 'SYSTEM', id: 'anonymous' }, origin: 'rest' },
          () => bookkeeping('auth.agent-last-used', () => this.authRepo.touchAgentLastUsed(agent.id, now)),
        );
      } catch (error: unknown) {
        // Fail open: last used is a display value, not an auth decision, so a write error must not refuse a
        // key that the lookup just proved valid.
        const message = error instanceof Error ? error.message : String(error);
        this.combinedLogger.warn(`Could not record last used for agent ${agent.id}: ${message}`);
      }
    }

    request['user'] = await this.agentAuthProvider.buildPrincipal(agent);

    return true;
  }

  private bearerToken(request: Record<string, unknown>): string {
    const headers = request['headers'] as Record<string, string | string[]> | undefined;
    const value = headers?.['authorization'];
    const header = Array.isArray(value) ? value[0] : (value ?? '');
    return header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  }

  private async authenticateRunner(rawKey: string): Promise<RunnerPrincipal> {
    const secret = this.authConfig.apiKeySecret;
    if (!secret) {
      this.combinedLogger.error('auth.apiKeySecret not configured');
      throw new AuthException({}, 'fleet.runnerAuth');
    }
    const keyHash = createHmac('sha256', secret).update(rawKey).digest('hex');
    const runner = await this.authRepo.findRunnerByKeyHash(keyHash);
    if (!runner) throw new AuthException({}, 'fleet.runnerAuth');
    return toRunnerPrincipal(runner);
  }
}

export function toRunnerPrincipal(runner: RunnerDomain): RunnerPrincipal {
  return {
    actorType: 'runner',
    id: runner.id,
    name: runner.name,
    runnerName: runner.name,
    labels: runner.labels,
    enabled: runner.enabled,
    capacity: runner.capacity,
    blacklisted: false,
    revoked: false,
    authorities: [],
  };
}

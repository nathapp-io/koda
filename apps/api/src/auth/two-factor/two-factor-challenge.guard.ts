import { type CanActivate, type ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { TwoFactorChallenge } from '@nathapp/nestjs-auth-2fa';
import { AuthException } from '@nathapp/nestjs-common';
import { runWithActionContext } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import {
  MAX_CHALLENGE_ATTEMPTS,
  PrismaTwoFactorChallengeStore,
  type ChallengeKind,
} from './two-factor-challenge.store';

// The kind lives with the store that maps it onto the enrollment column; re-exported here so the route
// decorators and their readers keep importing it from this file.
export type { ChallengeKind } from './two-factor-challenge.store';

export const TWO_FACTOR_CHALLENGE_KIND = 'koda:two-factor-challenge-kind';
export const TwoFactorChallengeKind = (kind: ChallengeKind) => SetMetadata(TWO_FACTOR_CHALLENGE_KIND, kind);

/** The parts of a challenge-authenticated request used by the guards and handler. */
export interface TwoFactorChallengedRequest {
  user?: { id: string };
  body?: unknown;
  twoFactorChallenge?: TwoFactorChallenge;
}

/**
 * Claims one bounded attempt before any code check, including enrollment setup calls.
 * The route, never the client, chooses the kind. Guard writes precede the request interceptor,
 * so claiming explicitly opens the anonymous public-route context and a bookkeeping scope.
 */
@Injectable()
export class TwoFactorChallengeGuard implements CanActivate {
  constructor(
    private readonly challenges: PrismaTwoFactorChallengeStore,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<TwoFactorChallengedRequest>();
    const kind = this.reflector.getAllAndOverride<ChallengeKind>(TWO_FACTOR_CHALLENGE_KIND, [ctx.getHandler(), ctx.getClass()]);
    if (kind !== 'signIn' && kind !== 'enrollment') throw new AuthException({}, 'auth.twoFactorChallengeInvalid');
    const presented = (req.body as Record<string, unknown> | undefined)?.challengeToken;

    const challenge = await runWithActionContext(
      { actor: { type: 'SYSTEM', id: 'anonymous' }, origin: 'rest' },
      () => bookkeeping('auth.two-factor-verify', () => this.challenges.claimAttempt(
        typeof presented === 'string' ? presented : '',
        kind,
        MAX_CHALLENGE_ATTEMPTS,
      )),
    );
    if (challenge === null) throw new AuthException({}, 'auth.twoFactorChallengeInvalid');

    // This proves an id, not session claims. The interceptor attributes the handler to this USER.
    req.user = { id: challenge.userId };
    req.twoFactorChallenge = challenge;
    return true;
  }
}

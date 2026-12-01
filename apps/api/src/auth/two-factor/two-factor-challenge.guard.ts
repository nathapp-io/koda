import { type CanActivate, type ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthException } from '@nathapp/nestjs-common';
import { runWithActionContext } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { TwoFactorChallengeStore, type ClaimedChallenge } from './two-factor-challenge.store';

export type ChallengeKind = 'signIn' | 'enrollment';
export const TWO_FACTOR_CHALLENGE_KIND = 'koda:two-factor-challenge-kind';
export const TwoFactorChallengeKind = (kind: ChallengeKind) => SetMetadata(TWO_FACTOR_CHALLENGE_KIND, kind);

/** The parts of a challenge-authenticated request used by the guards and handler. */
export interface TwoFactorChallengedRequest {
  user?: { id: string };
  body?: unknown;
  twoFactorChallenge?: ClaimedChallenge;
}

/**
 * Claims one bounded attempt before any code check, including enrollment setup calls.
 * The route, never the client, chooses the kind. Guard writes precede the request interceptor,
 * so claiming explicitly opens the anonymous public-route context and a bookkeeping scope.
 */
@Injectable()
export class TwoFactorChallengeGuard implements CanActivate {
  constructor(
    private readonly challenges: TwoFactorChallengeStore,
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
        kind === 'enrollment',
      )),
    );
    if (challenge === null) throw new AuthException({}, 'auth.twoFactorChallengeInvalid');

    // This proves an id, not session claims. The interceptor attributes the handler to this USER.
    req.user = { id: challenge.userId };
    req.twoFactorChallenge = challenge;
    return true;
  }
}

import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { AuthException } from '@nathapp/nestjs-common';
import { runWithActionContext } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import type { UserPrincipal } from '../principal/koda-principal.types';
import { TwoFactorChallengeStore, type ClaimedChallenge } from './two-factor-challenge.store';

/** The body field a client presents its challenge token in, the name `TwoFactorLoginRequestDto` uses. */
const CHALLENGE_TOKEN_FIELD = 'challengeToken';

/** The parts of a request this guard reads and writes. */
export interface TwoFactorChallengedRequest {
  user?: UserPrincipal;
  body?: unknown;
  /** Set by this guard: the challenge the rest of the request runs for. */
  twoFactorChallenge?: ClaimedChallenge;
}

/**
 * account-2fa — the sign-in step between the password and the second factor.
 *
 * A challenge is the only credential these routes have: `@Public()` opts them out of the global guard,
 * and the token the client kept from its password step is what names the user. One attempt is counted per
 * call — including the calls that fail later, in the code guard or the handler — so a client cannot guess
 * codes for free by retrying the same token, and the fifth refusal that spends the budget turns the token
 * into a plain 401 (`auth.twoFactorChallengeInvalid`) like an expired one.
 *
 * Claiming writes (`attempts = attempts + 1`), and guards run before the interceptor opens the request's
 * audit scope, so the claim needs its own action context. No principal exists yet at this point — the
 * password step answered without a session — hence the `anonymous` system actor, the id the context
 * documentation gives to exactly this request. The claim is bookkeeping, not an audited action: the entry
 * a completed sign-in writes is `session.login`'s own.
 */
@Injectable()
export class TwoFactorChallengeGuard implements CanActivate {
  constructor(private readonly challenges: TwoFactorChallengeStore) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<TwoFactorChallengedRequest>();
    const presented = (req.body as Record<string, unknown> | undefined)?.[CHALLENGE_TOKEN_FIELD];

    const challenge = await runWithActionContext(
      { actor: { type: 'SYSTEM', id: 'anonymous' }, origin: 'rest' },
      () => bookkeeping('auth.two-factor-challenge', () => this.challenges.claimAttempt(
        typeof presented === 'string' ? presented : '',
        // Sign-in only: this guard is listed on the sign-in route, whose challenge kind is not a property
        // of the client's body. US-008's enrollment routes claim their own kind.
        false,
      )),
    );
    if (challenge === null) throw new AuthException({}, 'auth.twoFactorChallengeInvalid');

    // The challenge names the user the rest of the request runs for. `TwoFactorCodeGuard` reads
    // `body['2fa']` against that user, and the handler completes the sign-in for it. The principal is
    // minimal on purpose: the challenge proves an id, not a session or a set of claims.
    req.user = {
      actorType: 'user',
      id: challenge.userId,
      name: '',
      role: 'MEMBER',
      email: '',
      blacklisted: false,
      revoked: false,
      authorities: [],
    };
    req.twoFactorChallenge = challenge;
    return true;
  }
}

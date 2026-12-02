import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import type { IPrincipal } from '@nathapp/nestjs-auth';
import { TwoFactorForceGuard, type TwoFactorChallenge } from '@nathapp/nestjs-auth-2fa';
import { AuthException, TwoFactorInvalidException } from '@nathapp/nestjs-common';
import { runWithActionContext } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { isUserPrincipal, type KodaPrincipal } from '../principal/koda-principal.types';
import { RecoveryCodeService } from './recovery-code.service';

/** The part of the request this guard reads: the principal the combined-auth guard set, and the body. */
interface TwoFactorCodeRequest {
  user?: KodaPrincipal | { id: string };
  body?: unknown;
  /** Set by `TwoFactorChallengeGuard` on the sign-in route: the challenge this request holds. */
  twoFactorChallenge?: TwoFactorChallenge;
}

/** The body field that presents a recovery code instead of a TOTP code, the name `TwoFactorCodeDto` uses. */
const RECOVERY_CODE_FIELD = 'recoveryCode';

/**
 * account-2fa US-004 — the second factor on an account route: a TOTP code, or a recovery code.
 *
 * A user whose authenticator is lost must still be able to turn 2FA off or replace the printed codes, so
 * the step-up accepts either. Which one is decided by the body: a non-empty `recoveryCode` is consumed as
 * a single-use code, and anything else is the library force guard's business, which reads `body['2fa']` and
 * answers 403/40005 when neither is present and 403/40006 when the code is wrong.
 *
 * Both branches run inside the request user's action context and under the `auth.two-factor-verify`
 * bookkeeping reason, because verifying a code writes: the delegated library guard claims the TOTP step in
 * the replay store, and `consume` marks the recovery code used. Guards run before the interceptor opens the
 * request's audit scope, and a write with no action context is refused in test and dev — hence the context
 * here. Neither mark is an audited action (spec §"US-004 only: auditing a recovery-code use"), so the
 * reason keeps them out of the scope tally instead of forcing a misleading audit entry.
 *
 * The guard runs after `CurrentPasswordGuard`, so a wrong password never reaches it and no code is consumed
 * by a request that failed the password check.
 */
@Injectable()
export class TwoFactorCodeGuard implements CanActivate {
  constructor(
    private readonly recoveryCodes: RecoveryCodeService,
    private readonly forceGuard: TwoFactorForceGuard,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<TwoFactorCodeRequest>();
    const principal = req.user;
    // A 2FA step-up is a user's own account action: an agent key and a token without a session never
    // reach the code check, exactly as `/auth/me` and the session routes answer them. The sign-in route is
    // the one caller with no session to offer — a challenge is its credential instead (see
    // `TwoFactorChallengeGuard`), and it is the challenge the code is then checked against.
    if (!principal) throw new AuthException({}, 'auth');
    if (req.twoFactorChallenge !== undefined) {
      if (req.twoFactorChallenge.userId !== principal.id) throw new AuthException({}, 'auth');
    } else if (!('actorType' in principal) || !isUserPrincipal(principal) || !principal.sessionId) {
      throw new AuthException({}, 'auth');
    }

    const recoveryCode = (req.body as Record<string, unknown> | undefined)?.[RECOVERY_CODE_FIELD];

    return await runWithActionContext({ actor: { type: 'USER', id: principal.id }, origin: 'rest' }, () =>
      bookkeeping('auth.two-factor-verify', () => this.verify(ctx, principal.id, recoveryCode)),
    );
  }

  /** The step-up itself: a presented recovery code, else the library guard's TOTP verification. */
  private async verify(ctx: ExecutionContext, userId: string, recoveryCode: unknown): Promise<boolean> {
    if (typeof recoveryCode === 'string' && recoveryCode.length > 0) {
      // True means this request won the single use: a used, unknown or malformed code is one refusal, so
      // a client that guesses cannot tell a code it already spent from one that never existed. The store
      // takes the library's `IPrincipal` now (two-factor core-guard US-002); only the id is read.
      const user = { id: userId } as IPrincipal;
      if (!(await this.recoveryCodes.consume(user, recoveryCode))) throw new TwoFactorInvalidException();
      return true;
    }

    return await this.forceGuard.canActivate(ctx);
  }
}

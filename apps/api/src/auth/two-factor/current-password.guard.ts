import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { AuthException, ForbiddenAppException } from '@nathapp/nestjs-common';
import * as bcrypt from 'bcrypt';
import { PrismaAuthRepository } from '../prisma-auth.repository';
import { isUserPrincipal, type KodaPrincipal } from '../principal/koda-principal.types';

/** The part of the request this guard reads: the principal the combined-auth guard set, and the body. */
interface CurrentPasswordRequest {
  user?: KodaPrincipal;
  body?: unknown;
}

/** The body field the caller proves the account password in; `ChangePasswordDto` names it the same way. */
const PASSWORD_FIELD = 'password';

/**
 * account-2fa US-002 — the step-up every account 2FA change asks for: the caller's own password.
 *
 * A second factor protects the account, so turning it on, replacing its recovery codes or turning it off
 * must not be possible from a stolen access token alone. The guard reads the password the request body
 * carries and compares it with the stored hash; a missing or wrong one is the same 403 that
 * `ChangePassword` answers, so the client shows one message.
 *
 * It only reads, and it runs before `TwoFactorForceGuard` (US-004): a wrong password must never consume a
 * TOTP step or a recovery code.
 *
 * The guards run before the validation pipe, so the body read here is the parsed JSON as the client sent
 * it, not the whitelisted DTO the handler receives.
 */
@Injectable()
export class CurrentPasswordGuard implements CanActivate {
  constructor(private readonly authRepo: PrismaAuthRepository) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<CurrentPasswordRequest>();
    const principal = req.user;
    // A 2FA change is a user's own account action: an agent key and a token without a session never
    // reach the password check, exactly as `/auth/me` and the session routes answer them.
    if (!isUserPrincipal(principal) || !principal.sessionId) throw new AuthException({}, 'auth');

    const user = await this.authRepo.findUserById(principal.id);
    // A principal whose account is gone or disabled cannot prove a password — the stale token is the
    // problem, so this answers 401 like the routes that load the same user.
    if (!user || user.disabled) throw new AuthException({}, 'auth');

    const password = (req.body as Record<string, unknown> | undefined)?.[PASSWORD_FIELD];
    if (typeof password !== 'string' || !(await bcrypt.compare(password, user.passwordHash))) {
      throw new ForbiddenAppException({}, 'auth.currentPasswordWrong');
    }

    return true;
  }
}

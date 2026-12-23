import { type ExecutionContext, Injectable } from '@nestjs/common';
import { TwoFactorForceGuard } from '@nathapp/nestjs-auth-2fa';
import { AuthException, ForbiddenAppException } from '@nathapp/nestjs-common';
import { PasskeyStepUpService } from '../passkeys/passkey-step-up.service';
import { isUserPrincipal, type KodaPrincipal } from '../principal/koda-principal.types';
import { CurrentPasswordGuard } from '../two-factor/current-password.guard';

/** Judges the one proof a request carries. The first one present is judged and no other is tried. */
@Injectable()
export class IdentityProofService {
  constructor(
    private readonly password: CurrentPasswordGuard,
    // Not `TwoFactorWhenEnabledGuard`: that one lets an account without 2FA through.
    private readonly twoFactor: TwoFactorForceGuard,
    private readonly passkey: PasskeyStepUpService,
  ) {}

  async prove(ctx: ExecutionContext, body: Readonly<Record<string, unknown>>): Promise<boolean> {
    const principal = ctx.switchToHttp().getRequest<{ user?: KodaPrincipal }>().user;
    if (!principal || !isUserPrincipal(principal) || !principal.sessionId) throw new AuthException({}, 'auth');

    if (body['passkey'] !== undefined) {
      await this.passkey.prove(principal.id, principal.sessionId, body['passkey'], new Date());
      return true;
    }
    if (body['2fa'] !== undefined || body['recoveryCode'] !== undefined) return await this.twoFactor.canActivate(ctx);
    if (body['password'] !== undefined) return await this.password.canActivate(ctx);
    throw new ForbiddenAppException({}, 'auth.identityProofRequired');
  }
}

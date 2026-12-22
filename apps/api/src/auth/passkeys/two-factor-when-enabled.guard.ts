import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { TwoFactorForceGuard } from '@nathapp/nestjs-auth-2fa';
import { isUserPrincipal, type KodaPrincipal } from '../principal/koda-principal.types';
import { TwoFactorService } from '../two-factor/two-factor.service';

/**
 * Lets an account without 2FA through and otherwise delegates to the core `TwoFactorForceGuard`
 * (which alone refuses accounts without 2FA). An unset encryption key is never a skip: the core guard's
 * 503 `auth.twoFactorUnavailable` answers.
 */
@Injectable()
export class TwoFactorWhenEnabledGuard implements CanActivate {
  constructor(
    private readonly twoFactor: TwoFactorService,
    private readonly force: TwoFactorForceGuard,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const principal = ctx.switchToHttp().getRequest<{ user?: KodaPrincipal }>().user;
    if (!isUserPrincipal(principal)) return true; // the step-up guard before this one already refused
    if (!(await this.twoFactor.isEnabled(principal.id))) return true;
    return this.force.canActivate(ctx) as Promise<boolean> | boolean;
  }
}

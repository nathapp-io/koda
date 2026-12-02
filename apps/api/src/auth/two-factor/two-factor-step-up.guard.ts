import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { AuthException } from '@nathapp/nestjs-common';
import type { TwoFactorChallenge } from '@nathapp/nestjs-auth-2fa';
import { isUserPrincipal, type KodaPrincipal } from '../principal/koda-principal.types';

@Injectable()
export class TwoFactorStepUpGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<{
      user?: KodaPrincipal | { id: string };
      twoFactorChallenge?: TwoFactorChallenge;
    }>();
    const principal = req.user;
    if (!principal) throw new AuthException({}, 'auth');
    if (req.twoFactorChallenge !== undefined) {
      if (req.twoFactorChallenge.userId !== principal.id) throw new AuthException({}, 'auth');
      return true;
    }
    if (!('actorType' in principal) || !isUserPrincipal(principal) || !principal.sessionId) {
      throw new AuthException({}, 'auth');
    }
    return true;
  }
}

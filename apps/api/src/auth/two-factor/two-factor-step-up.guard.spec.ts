import type { ExecutionContext } from '@nestjs/common';
import { AuthException } from '@nathapp/nestjs-common';
import type { TwoFactorChallenge } from '@nathapp/nestjs-auth-2fa';
import type { KodaPrincipal } from '../principal/koda-principal.types';
import { TwoFactorStepUpGuard } from './two-factor-step-up.guard';

describe('TwoFactorStepUpGuard', () => {
  const guard = new TwoFactorStepUpGuard();
  const user = { actorType: 'user', id: 'u1', sessionId: 's1' } as KodaPrincipal;
  const challenge: TwoFactorChallenge = {
    id: 'c1', userId: 'u1', kind: 'signIn', attempts: 1, expiresAt: new Date(),
  };
  const context = (request: unknown) => ({
    switchToHttp: () => ({ getRequest: () => request }),
  }) as ExecutionContext;

  it('AC-1: refuses a missing principal and a challenge belonging to another user', () => {
    expect(() => guard.canActivate(context({}))).toThrow(AuthException);
    expect(() => guard.canActivate(context({ user, twoFactorChallenge: { ...challenge, userId: 'u2' } })))
      .toThrow(AuthException);
  });

  it('AC-2: refuses an agent or a session-less user without a challenge', () => {
    const agent = { actorType: 'agent', id: 'a1' } as KodaPrincipal;
    const sessionless = { actorType: 'user', id: 'u1' } as KodaPrincipal;
    expect(() => guard.canActivate(context({ user: agent }))).toThrow(AuthException);
    expect(() => guard.canActivate(context({ user: sessionless }))).toThrow(AuthException);
  });

  it('AC-3: allows a session-bearing user and a matching challenge principal', () => {
    expect(guard.canActivate(context({ user }))).toBe(true);
    expect(guard.canActivate(context({ user: { actorType: 'user', id: 'u1' }, twoFactorChallenge: challenge }))).toBe(true);
  });
});

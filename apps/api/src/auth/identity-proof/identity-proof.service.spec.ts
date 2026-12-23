import type { ExecutionContext } from '@nestjs/common';
import type { TwoFactorForceGuard } from '@nathapp/nestjs-auth-2fa';
import type { PasskeyStepUpService } from '../passkeys/passkey-step-up.service';
import type { CurrentPasswordGuard } from '../two-factor/current-password.guard';
import { IdentityProofService } from './identity-proof.service';

function setup(user: unknown) {
  const password = { canActivate: vi.fn(async () => true) };
  const twoFactor = { canActivate: vi.fn(async () => true) };
  const passkey = { prove: vi.fn(async () => undefined) };
  const service = new IdentityProofService(
    password as unknown as CurrentPasswordGuard,
    twoFactor as unknown as TwoFactorForceGuard,
    passkey as unknown as PasskeyStepUpService,
  );
  const ctx = { switchToHttp: () => ({ getRequest: () => ({ user }) }) } as unknown as ExecutionContext;
  return { password, twoFactor, passkey, prove: (body: Record<string, unknown>) => service.prove(ctx, body) };
}

describe('IdentityProofService', () => {
  it.each([undefined, { id: 'u1', actorType: 'user' }, { id: 'a1', actorType: 'agent' }])(
    'judges no proof of a caller without a user session (%j)', async (user) => {
      const { prove, password, twoFactor, passkey } = setup(user);
      await expect(prove({ password: 'pw', '2fa': '123456', passkey: {} })).rejects.toMatchObject({ message: expect.stringContaining('auth') });
      expect(password.canActivate).not.toHaveBeenCalled();
      expect(twoFactor.canActivate).not.toHaveBeenCalled();
      expect(passkey.prove).not.toHaveBeenCalled();
    });
});

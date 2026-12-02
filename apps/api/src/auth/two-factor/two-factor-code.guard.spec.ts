import type { ExecutionContext } from '@nestjs/common';
import type { TwoFactorForceGuard } from '@nathapp/nestjs-auth-2fa';
import { AppException, AuthException, TwoFactorInvalidException } from '@nathapp/nestjs-common';
import { currentContext } from '../../action-context/action-context';
import type { KodaPrincipal } from '../principal/koda-principal.types';
import { TwoFactorCodeGuard } from './two-factor-code.guard';
import type { RecoveryCodeService } from './recovery-code.service';

/**
 * account-2fa US-004 — the recovery-aware code guard, without a database.
 *
 * The guard is the account step-up's second half: a recovery code is consumed exactly like a TOTP code
 * is verified, and anything else is the library's force guard's business. So the library guard is a
 * double here and the spec pins *delegation* — the same execution context, the request user's id, and
 * the action context the write needs — not how a TOTP code is verified (`two-factor-enable` and the
 * integration suite own that).
 */

const user = { actorType: 'user', id: 'u1', email: 'u1@example.test', sessionId: 's1' } as KodaPrincipal;
const agent = { actorType: 'agent', id: 'a1', slug: 'a1', status: 'ACTIVE' } as KodaPrincipal;

/** The thrown error, asserted to be the app exception the filter would answer with. */
async function thrown(run: () => Promise<unknown>): Promise<AppException> {
  const error = await run().then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AppException);
  return error as AppException;
}

describe('TwoFactorCodeGuard', () => {
  let consume: ReturnType<typeof vi.fn>;
  let canActivate: ReturnType<typeof vi.fn>;
  let guard: TwoFactorCodeGuard;

  const contextFor = (
    body: unknown,
    principal: KodaPrincipal | undefined = user,
  ): ExecutionContext =>
    ({
      switchToHttp: () => ({ getRequest: () => ({ user: principal, body }) }),
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    consume = vi.fn(async () => true);
    canActivate = vi.fn(async () => true);
    guard = new TwoFactorCodeGuard(
      { consume } as unknown as RecoveryCodeService,
      { canActivate } as unknown as TwoFactorForceGuard,
    );
  });

  it('AC-1: delegates to the library force guard with the same execution context when no recovery code is given', async () => {
    const ctx = contextFor({ '2fa': '123456' });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);

    expect(canActivate.mock.calls).toEqual([[ctx]]);
    expect(canActivate.mock.calls[0][0]).toBe(ctx);
    expect(consume).not.toHaveBeenCalled();
  });

  it('AC-1: answers the force guard’s refusal as it comes, without consuming anything', async () => {
    const ctx = contextFor({});
    canActivate.mockRejectedValueOnce(new TwoFactorInvalidException());

    const error = await thrown(() => guard.canActivate(ctx));

    expect(error).toBeInstanceOf(TwoFactorInvalidException);
    expect(error.code).toBe(40006);
    expect(consume).not.toHaveBeenCalled();
  });

  it('AC-2: consumes the presented recovery code for the request user and allows the request', async () => {
    const ctx = contextFor({ recoveryCode: 'ABCDE-FGHIJ' });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);

    // The store is the library's now (two-factor core-guard US-002): it takes the principal, not a bare id.
    expect(consume.mock.calls).toEqual([[{ id: user.id }, 'ABCDE-FGHIJ']]);
    expect(canActivate).not.toHaveBeenCalled();
  });

  it('AC-3: refuses a recovery code the service does not accept with the invalid-code exception', async () => {
    consume.mockResolvedValueOnce(false);

    const error = await thrown(() => guard.canActivate(contextFor({ recoveryCode: 'ABCDE-FGHIJ' })));

    expect(error).toBeInstanceOf(TwoFactorInvalidException);
    expect(error.code).toBe(40006);
    expect(canActivate).not.toHaveBeenCalled();
  });

  it('AC-4: runs the force guard inside the request user’s action context', async () => {
    let seen: ReturnType<typeof currentContext>;

    canActivate.mockImplementationOnce(async () => {
      seen = currentContext();
      return true;
    });

    await guard.canActivate(contextFor({ '2fa': '123456' }));

    expect(seen).toMatchObject({ actor: { type: 'USER', id: user.id }, origin: 'rest' });
  });

  it('runs the recovery-code consume inside the same action context', async () => {
    let seen: ReturnType<typeof currentContext>;

    consume.mockImplementationOnce(async () => {
      seen = currentContext();
      return true;
    });

    await guard.canActivate(contextFor({ recoveryCode: 'ABCDE-FGHIJ' }));

    expect(seen).toMatchObject({ actor: { type: 'USER', id: user.id }, origin: 'rest' });
  });

  it('treats an empty recovery code as none and leaves a recovery-code consume out of it', async () => {
    const ctx = contextFor({ recoveryCode: '', '2fa': '123456' });

    await guard.canActivate(ctx);

    expect(consume).not.toHaveBeenCalled();
    expect(canActivate.mock.calls).toEqual([[ctx]]);
  });

  it('refuses an agent principal and a session-less token with the auth 401 before any code work', async () => {
    const sessionless = { actorType: 'user', id: 'u1', email: 'u1@example.test' } as KodaPrincipal;

    const agentError = await thrown(() => guard.canActivate(contextFor({ '2fa': '123456' }, agent)));
    const sessionError = await thrown(() =>
      guard.canActivate(contextFor({ recoveryCode: 'ABCDE-FGHIJ' }, sessionless)),
    );

    expect(agentError).toBeInstanceOf(AuthException);
    expect(agentError.httpStatus).toBe(401);
    expect(sessionError).toBeInstanceOf(AuthException);
    expect(sessionError.httpStatus).toBe(401);
    expect(consume).not.toHaveBeenCalled();
    expect(canActivate).not.toHaveBeenCalled();
  });

  it('admits a session-less principal that holds a claimed sign-in challenge, still checking its code', async () => {
    const request = {
      user: { id: 'u1' },
      body: { '2fa': '123456' },
      twoFactorChallenge: { id: 'challenge-1', userId: 'u1' },
    };
    const ctx = { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;

    await expect(guard.canActivate(ctx)).resolves.toBe(true);

    // The challenge is the credential the missing session would have been, and the code is still checked.
    expect(canActivate.mock.calls).toEqual([[ctx]]);
    expect(consume).not.toHaveBeenCalled();
  });
});

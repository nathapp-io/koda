import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppException, AuthException } from '@nathapp/nestjs-common';
import type { TwoFactorChallenge } from '@nathapp/nestjs-auth-2fa';
import { currentContext } from '../../action-context/action-context';
import type { PrismaTwoFactorChallengeStore } from './two-factor-challenge.store';
import { TwoFactorChallengeGuard, TwoFactorChallengeKind, type ChallengeKind } from './two-factor-challenge.guard';

/**
 * account-2fa — the sign-in challenge guard, without a database.
 *
 * The guard is the request's only credential check on the code step: it claims one attempt against the
 * presented token and names the user the rest of the request runs for. What the store decides (unknown,
 * expired, consumed, other kind, out of attempts) is its own subject; this spec pins the guard's
 * contract — the token, kind and budget it presents, the refusals collapsing into one 401, the principal
 * and the challenge it leaves on the request, and the action context the claim write needs.
 *
 * The claimed challenge is the core `TwoFactorChallenge`, and `ChallengeKind` is re-exported by the guard
 * so the route decorators and their readers keep one spelling of the two kinds.
 */

const SIGN_IN_KIND: ChallengeKind = 'signIn';
const ENROLLMENT_KIND: ChallengeKind = 'enrollment';

const claimed: TwoFactorChallenge = {
  id: 'challenge-1',
  userId: 'u1',
  kind: SIGN_IN_KIND,
  binding: 'fingerprint',
  attempts: 1,
  expiresAt: new Date('2030-01-01T00:00:00.000Z'),
};

/** The thrown error, asserted to be the app exception the filter would answer with. */
async function thrown(run: () => Promise<unknown>): Promise<AppException> {
  const error = await run().then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AppException);
  return error as AppException;
}

describe('TwoFactorChallengeGuard', () => {
  let claimAttempt: ReturnType<typeof vi.fn>;
  let guard: TwoFactorChallengeGuard;

  /** The request as the guard reads it; `request` is reused so the spec can assert what it left behind. */
  class Routes {
    @TwoFactorChallengeKind('signIn')
    signIn() {}
    @TwoFactorChallengeKind('enrollment')
    enrollment() {}
    undeclared() {}
  }
  const contextFor = (body: unknown, request: Record<string, unknown> = { body }, kind: keyof Routes = 'signIn'): ExecutionContext =>
    ({
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => Routes.prototype[kind],
      getClass: () => Routes,
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    claimAttempt = vi.fn(async () => claimed);
    guard = new TwoFactorChallengeGuard({ claimAttempt } as unknown as PrismaTwoFactorChallengeStore, new Reflector());
  });

  it('claims the presented token as a sign-in challenge with the bounded attempt budget', async () => {
    await expect(guard.canActivate(contextFor({ challengeToken: 'tok-1' }))).resolves.toBe(true);

    expect(claimAttempt.mock.calls).toEqual([['tok-1', 'signIn', 5]]);
  });

  it('AC-10: claims an enrollment route as the enrollment kind, not as a boolean the route could flip', async () => {
    await expect(guard.canActivate(contextFor({ challengeToken: 'enrollment-token' }, undefined, 'enrollment')))
      .resolves.toBe(true);

    expect(claimAttempt.mock.calls).toEqual([['enrollment-token', 'enrollment', 5]]);
  });

  it('AC-11: names the user the challenge belongs to and leaves that very challenge on the request', async () => {
    const enrollmentChallenge: TwoFactorChallenge = {
      ...claimed, kind: ENROLLMENT_KIND, binding: 'fp-2', attempts: 2,
    };
    claimAttempt.mockResolvedValueOnce(enrollmentChallenge);
    const request: Record<string, unknown> = { body: { challengeToken: 'enrollment-token' } };

    await guard.canActivate(contextFor(undefined, request, 'enrollment'));

    expect(request['user']).toEqual({ id: enrollmentChallenge.userId });
    expect(request['twoFactorChallenge']).toBe(enrollmentChallenge);
  });

  it('refuses an unknown, expired, consumed or spent-out challenge with the 401 challenge key', async () => {
    claimAttempt.mockResolvedValueOnce(null);
    const request: Record<string, unknown> = { body: { challengeToken: 'tok-1' } };

    const error = await thrown(() => guard.canActivate(contextFor(undefined, request)));

    expect(error).toBeInstanceOf(AuthException);
    expect(error.httpStatus).toBe(401);
    expect(error.prefix).toBe('auth.twoFactorChallengeInvalid');
    // Nothing is named and nothing is left behind: a refused request runs for no user at all.
    expect(request['user']).toBeUndefined();
    expect(request['twoFactorChallenge']).toBeUndefined();
  });

  it.each([
    ['no body', undefined],
    ['an empty body', {}],
    ['a token that is not a string', { challengeToken: ['tok-1'] }],
  ])('presents the empty token when the body has %s', async (_label, body) => {
    claimAttempt.mockResolvedValueOnce(null);

    const error = await thrown(() => guard.canActivate(contextFor(body)));

    expect(claimAttempt.mock.calls).toEqual([['', 'signIn', 5]]);
    expect(error.httpStatus).toBe(401);
  });

  it('fails closed when a route declares no challenge kind', async () => {
    const ctx = contextFor({ challengeToken: 'tok-1' });
    vi.spyOn(ctx, 'getHandler').mockReturnValue(() => undefined);
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(AuthException);
    expect(claimAttempt).not.toHaveBeenCalled();
  });

  it('claims the attempt inside the anonymous system action context the write needs', async () => {
    let seen: ReturnType<typeof currentContext>;

    claimAttempt.mockImplementationOnce(async () => {
      seen = currentContext();
      return claimed;
    });

    await guard.canActivate(contextFor({ challengeToken: 'tok-1' }));

    expect(seen).toMatchObject({ actor: { type: 'SYSTEM', id: 'anonymous' }, origin: 'rest' });
  });
});

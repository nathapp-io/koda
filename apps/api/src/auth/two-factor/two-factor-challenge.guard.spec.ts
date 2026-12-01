import type { ExecutionContext } from '@nestjs/common';
import { AppException, AuthException } from '@nathapp/nestjs-common';
import { currentContext } from '../../action-context/action-context';
import { TwoFactorChallengeGuard } from './two-factor-challenge.guard';
import type { TwoFactorChallengeStore, ClaimedChallenge } from './two-factor-challenge.store';

/**
 * account-2fa — the sign-in challenge guard, without a database.
 *
 * The guard is the request's only credential check on the code step: it claims one attempt against the
 * presented token and names the user the rest of the request runs for. What the store decides (unknown,
 * expired, consumed, other kind, out of attempts) is its own subject; this spec pins the guard's
 * contract — the token it presents, the four refusals collapsing into one 401, the principal and the
 * challenge it leaves on the request, and the action context the claim write needs.
 */

const claimed: ClaimedChallenge = {
  id: 'challenge-1',
  userId: 'u1',
  passwordFingerprint: 'fingerprint',
  enrollment: false,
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
  const contextFor = (body: unknown, request: Record<string, unknown> = { body }): ExecutionContext =>
    ({
      switchToHttp: () => ({ getRequest: () => request }),
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    claimAttempt = vi.fn(async () => claimed);
    guard = new TwoFactorChallengeGuard({ claimAttempt } as unknown as TwoFactorChallengeStore);
  });

  it('claims the presented token as a sign-in challenge and allows the request', async () => {
    await expect(guard.canActivate(contextFor({ challengeToken: 'tok-1' }))).resolves.toBe(true);

    expect(claimAttempt.mock.calls).toEqual([['tok-1', false]]);
  });

  it('names the user the challenge belongs to and leaves the challenge on the request', async () => {
    const request: Record<string, unknown> = { body: { challengeToken: 'tok-1' } };

    await guard.canActivate(contextFor(undefined, request));

    expect(request['user']).toMatchObject({ actorType: 'user', id: claimed.userId });
    expect(request['twoFactorChallenge']).toBe(claimed);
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

    expect(claimAttempt.mock.calls).toEqual([['', false]]);
    expect(error.httpStatus).toBe(401);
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

import { createHash } from 'node:crypto';
import type { PrismaTwoFactorRepository } from './prisma-two-factor.repository';
import { CHALLENGE_TTL_MS, MAX_CHALLENGE_ATTEMPTS, TwoFactorChallengeStore, hashChallengeToken, passwordFingerprint } from './two-factor-challenge.store';

/**
 * account-2fa — the sign-in challenge store, without a database.
 *
 * The store is the boundary between the plaintext token a client holds and the hashes the table keeps:
 * the token is generated here and only its sha256 is stored, and the password fingerprint is the hash of
 * the account's stored hash, so the completion can re-prove the password without ever seeing it. The
 * conditional statements that make an attempt and a single use exact live in the repository.
 */

const NOW = new Date('2026-12-01T10:00:00.000Z');

describe('TwoFactorChallengeStore', () => {
  let createChallenge: ReturnType<typeof vi.fn>;
  let claimChallengeAttempt: ReturnType<typeof vi.fn>;
  let consumeChallenge: ReturnType<typeof vi.fn>;
  let lockEnabledFactor: ReturnType<typeof vi.fn>;
  let store: TwoFactorChallengeStore;

  beforeEach(() => {
    createChallenge = vi.fn(async () => undefined);
    claimChallengeAttempt = vi.fn(async () => null);
    consumeChallenge = vi.fn(async () => true);
    lockEnabledFactor = vi.fn(async () => true);
    store = new TwoFactorChallengeStore(
      { createChallenge, claimChallengeAttempt, consumeChallenge, lockEnabledFactor } as unknown as PrismaTwoFactorRepository,
    );
  });

  it('creates a challenge that stores only hashes of the token and of the password hash', async () => {
    const issued = await store.create('u1', 'stored-password-hash', false, NOW);

    expect(createChallenge).toHaveBeenCalledExactlyOnceWith({
      userId: 'u1',
      tokenHash: hashChallengeToken(issued.token),
      passwordFingerprint: passwordFingerprint('stored-password-hash'),
      enrollment: false,
      expiresAt: new Date(NOW.getTime() + CHALLENGE_TTL_MS),
    });
    // 32 random bytes, base64url: the token is unguessable and never written anywhere in the clear.
    expect(issued.token).toHaveLength(43);
    expect(issued.expiresAt).toEqual(new Date(NOW.getTime() + CHALLENGE_TTL_MS));
  });

  it('issues a different token every time', async () => {
    const first = await store.create('u1', 'hash', false, NOW);
    const second = await store.create('u1', 'hash', false, NOW);

    expect(first.token).not.toBe(second.token);
  });

  it('claims an attempt by the hash of the presented token, for the requested kind and budget', async () => {
    await store.claimAttempt('tok-1', false, NOW);

    expect(claimChallengeAttempt).toHaveBeenCalledExactlyOnceWith(
      hashChallengeToken('tok-1'),
      false,
      NOW,
      MAX_CHALLENGE_ATTEMPTS,
    );
  });

  it('claims nothing for an empty token, without reaching the table', async () => {
    expect(await store.claimAttempt('', false, NOW)).toBeNull();
    expect(claimChallengeAttempt).not.toHaveBeenCalled();
  });

  it.each([true, false])('delegates the enabled-factor session fence (%s) to the repository', async (enabled) => {
    lockEnabledFactor.mockResolvedValueOnce(enabled);
    expect(await store.lockEnabledFactor('u1')).toBe(enabled);
    expect(lockEnabledFactor).toHaveBeenCalledExactlyOnceWith('u1');
  });

  it('spends a challenge by its id', async () => {
    expect(await store.consume('challenge-1', NOW)).toBe(true);

    expect(consumeChallenge).toHaveBeenCalledExactlyOnceWith('challenge-1', NOW);
  });

  it('answers false when another request already spent the challenge', async () => {
    consumeChallenge.mockResolvedValueOnce(false);

    expect(await store.consume('challenge-1', NOW)).toBe(false);
  });

  it('hashes the token with sha256 hex, the form the stored column keeps', async () => {
    expect(hashChallengeToken('tok-1')).toBe(createHash('sha256').update('tok-1').digest('hex'));
    expect(passwordFingerprint('hash')).toBe(createHash('sha256').update('hash').digest('hex'));
  });
});

import { createHash } from 'node:crypto';
import type { TwoFactorChallengeStore } from '@nathapp/nestjs-auth-2fa';
import type { PrismaTwoFactorRepository, TwoFactorChallengeRow } from './prisma-two-factor.repository';
import {
  CHALLENGE_TTL_SECONDS,
  MAX_CHALLENGE_ATTEMPTS,
  PrismaTwoFactorChallengeStore,
  hashChallengeToken,
  passwordFingerprint,
} from './two-factor-challenge.store';

/**
 * account-2fa — the sign-in challenge store, without a database.
 *
 * The store is the boundary between the plaintext token a client holds and the hashes the table keeps:
 * the token is generated here and only its sha256 is stored, and the binding carries the fingerprint of
 * the account's stored password hash, so the completion can re-prove the password without ever seeing it.
 * The conditional statements that make an attempt and a single use exact live in the repository.
 *
 * The class is the core `TwoFactorChallengeStore` (library 4.9), not a lookalike: the guards that consume
 * it are the library's, and AC-9 pins the assignability the interface requires.
 */

const NOW = new Date('2026-12-01T10:00:00.000Z');

/** The row the repository answers a claim with: the column shape, not the core challenge. */
function rowOf(overrides: Partial<TwoFactorChallengeRow> = {}): TwoFactorChallengeRow {
  return {
    id: 'c1',
    userId: 'u1',
    passwordFingerprint: 'fp',
    enrollment: false,
    attempts: 2,
    expiresAt: NOW,
    ...overrides,
  };
}

describe('PrismaTwoFactorChallengeStore', () => {
  let createChallenge: ReturnType<typeof vi.fn>;
  let claimChallengeAttempt: ReturnType<typeof vi.fn>;
  let consumeChallenge: ReturnType<typeof vi.fn>;
  let lockEnabledFactor: ReturnType<typeof vi.fn>;
  let store: PrismaTwoFactorChallengeStore;

  beforeEach(() => {
    createChallenge = vi.fn(async () => undefined);
    claimChallengeAttempt = vi.fn(async () => null);
    consumeChallenge = vi.fn(async () => true);
    lockEnabledFactor = vi.fn(async () => true);
    store = new PrismaTwoFactorChallengeStore(
      { createChallenge, claimChallengeAttempt, consumeChallenge, lockEnabledFactor } as unknown as PrismaTwoFactorRepository,
    );
  });

  describe('issue', () => {
    it('AC-1: stores a sign-in challenge with the binding as the fingerprint and the token only as its hash', async () => {
      const issued = await store.issue('u1', { kind: 'signIn', ttlSeconds: 300, binding: 'fp' }, NOW);

      expect(createChallenge).toHaveBeenCalledExactlyOnceWith({
        userId: 'u1',
        tokenHash: hashChallengeToken(issued.token),
        passwordFingerprint: 'fp',
        enrollment: false,
        expiresAt: new Date(NOW.getTime() + 300_000),
      });
      // 32 random bytes, base64url: the token is unguessable and never written anywhere in the clear.
      expect(issued.token).toHaveLength(43);
      expect(issued.expiresAt).toEqual(new Date(NOW.getTime() + 300_000));
    });

    it('AC-2: stores an enrollment challenge as the enrollment column of the row', async () => {
      await store.issue('u1', { kind: 'enrollment', ttlSeconds: 300, binding: 'fp' }, NOW);

      expect(createChallenge).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ userId: 'u1', enrollment: true, passwordFingerprint: 'fp' }),
      );
    });

    it('AC-3: refuses a kind this store does not issue, storing nothing', async () => {
      await expect(store.issue('u1', { kind: 'reset', ttlSeconds: 300, binding: 'fp' }, NOW))
        .rejects.toBeInstanceOf(TypeError);

      expect(createChallenge).not.toHaveBeenCalled();
    });

    it('AC-4: refuses a challenge with no binding, storing nothing', async () => {
      await expect(store.issue('u1', { kind: 'signIn', ttlSeconds: 300 }, NOW))
        .rejects.toBeInstanceOf(TypeError);

      expect(createChallenge).not.toHaveBeenCalled();
    });

    it('issues a different token every time', async () => {
      const first = await store.issue('u1', { kind: 'signIn', ttlSeconds: 300, binding: 'fp' }, NOW);
      const second = await store.issue('u1', { kind: 'signIn', ttlSeconds: 300, binding: 'fp' }, NOW);

      expect(first.token).not.toBe(second.token);
    });

    it('keeps the challenge lifetime the sign-in contract states', () => {
      expect(CHALLENGE_TTL_SECONDS).toBe(300);
    });
  });

  describe('claimAttempt', () => {
    it('AC-5: claims by the hash of the presented token, for the row kind and the given budget', async () => {
      await store.claimAttempt('tok-1', 'enrollment', 5, NOW);

      expect(claimChallengeAttempt).toHaveBeenCalledExactlyOnceWith(
        hashChallengeToken('tok-1'),
        true,
        NOW,
        5,
      );
    });

    it('AC-6: answers the claimed row as the core challenge, with the row kind and its fingerprint as the binding', async () => {
      claimChallengeAttempt.mockResolvedValueOnce(rowOf());

      await expect(store.claimAttempt('tok-1', 'signIn', 5, NOW)).resolves.toEqual({
        id: 'c1',
        userId: 'u1',
        kind: 'signIn',
        binding: 'fp',
        attempts: 2,
        expiresAt: NOW,
      });
    });

    it('AC-6: names the claimed kind as the row stores it, not as the caller asked for it', async () => {
      claimChallengeAttempt.mockResolvedValueOnce(rowOf({ enrollment: true }));

      await expect(store.claimAttempt('tok-1', 'enrollment', 5, NOW)).resolves.toMatchObject({
        kind: 'enrollment',
      });
    });

    it('AC-7: claims nothing for an empty token, without reaching the table', async () => {
      await expect(store.claimAttempt('', 'signIn', 5, NOW)).resolves.toBeNull();
      expect(claimChallengeAttempt).not.toHaveBeenCalled();
    });

    it('AC-8: claims nothing for a kind this store does not issue, without reaching the table', async () => {
      await expect(store.claimAttempt('tok-1', 'reset', 5, NOW)).resolves.toBeNull();
      expect(claimChallengeAttempt).not.toHaveBeenCalled();
    });

    it('answers null when the conditional claim matched no row', async () => {
      await expect(store.claimAttempt('tok-1', 'signIn', 5, NOW)).resolves.toBeNull();
    });

    it('caps the attempts at the store’s own budget', () => {
      expect(MAX_CHALLENGE_ATTEMPTS).toBe(5);
    });
  });

  describe('the rest of the store koda keeps', () => {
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
  });

  describe('the core contract', () => {
    it('AC-9: passes where the core TwoFactorChallengeStore interface is expected, with no cast', () => {
      // The parameter is the imported core interface: the call below only compiles while the class
      // satisfies it, which is what lets the library's guards and stores accept this instance.
      const asCoreStore = (candidate: TwoFactorChallengeStore): TwoFactorChallengeStore => candidate;

      expect(asCoreStore(store)).toBe(store);
    });

    it('hashes the token and the password fingerprint with sha256 hex, the form the stored columns keep', () => {
      expect(hashChallengeToken('tok-1')).toBe(createHash('sha256').update('tok-1').digest('hex'));
      expect(passwordFingerprint('hash')).toBe(createHash('sha256').update('hash').digest('hex'));
    });
  });
});

import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { PrismaTwoFactorRepository, type TwoFactorChallengeRow } from './prisma-two-factor.repository';

/** How long a sign-in may stay between its password step and its code step. */
export const CHALLENGE_TTL_MS = 5 * 60_000;
/** How many times one challenge may present a code before it is burnt; the sixth attempt answers like an expiry. */
export const MAX_CHALLENGE_ATTEMPTS = 5;
/** The token's length before base64url encoding, and what makes guessing one infeasible. */
const CHALLENGE_TOKEN_BYTES = 32;

/** The plaintext token a client presents, sent exactly once: only its hash is stored. */
export interface IssuedChallenge {
  token: string;
  expiresAt: Date;
}

/** A challenge this request claimed, as the guards pass it to the handler and the completion reads it. */
export type ClaimedChallenge = TwoFactorChallengeRow;

export function hashChallengeToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * The password fingerprint a challenge carries: the hash of the account's stored password hash at the
 * moment the password step passed. The completion re-reads the stored hash under the user row lock and
 * compares, so a password changed between the two steps refuses the session without storing anything.
 */
export function passwordFingerprint(passwordHash: string): string {
  return createHash('sha256').update(passwordHash).digest('hex');
}

/**
 * account-2fa — the sign-in challenge: what the server remembers between the password step and the code
 * step, and the only thing that lets the second step issue a session.
 *
 * The token is 32 random bytes, handed to the client in the challenge response and stored as
 * `sha256(token)`, so a leaked table row is not a sign-in. `claimAttempt` and `consume` are single
 * conditional statements in `PrismaTwoFactorRepository`: the attempt budget and the single use are
 * decided by the database, never by a read followed by a write.
 */
@Injectable()
export class TwoFactorChallengeStore {
  constructor(private readonly repo: PrismaTwoFactorRepository) {}

  /**
   * Creates the challenge of `userId` and answers the token in the clear, once.
   *
   * `passwordHash` is the stored hash the password step just verified, and `enrollment` names which step
   * the challenge belongs to: an enrollment challenge (US-008) may not be presented on the sign-in route
   * and vice versa, because `claimAttempt` filters on it.
   */
  async create(
    userId: string,
    passwordHash: string,
    enrollment: boolean,
    now: Date = new Date(),
  ): Promise<IssuedChallenge> {
    const token = randomBytes(CHALLENGE_TOKEN_BYTES).toString('base64url');
    const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS);
    await this.repo.createChallenge({
      userId,
      tokenHash: hashChallengeToken(token),
      passwordFingerprint: passwordFingerprint(passwordHash),
      enrollment,
      expiresAt,
    });
    return { token, expiresAt };
  }

  /**
   * Counts one attempt against the presented token and answers the challenge, or null when the token is
   * unknown, expired, already consumed, of the other kind, or out of attempts — all four are one refusal,
   * so a client that guesses learns nothing about which it hit.
   */
  async claimAttempt(
    token: string,
    enrollment: boolean,
    now: Date = new Date(),
  ): Promise<ClaimedChallenge | null> {
    // An absent or empty token is not hashed: the empty string has a perfectly valid sha256, and matching
    // it would claim whatever row happened to be stored under that hash.
    if (token.length === 0) return null;
    return await this.repo.claimChallengeAttempt(
      hashChallengeToken(token),
      enrollment,
      now,
      MAX_CHALLENGE_ATTEMPTS,
    );
  }

  /**
   * Re-proves that a sign-in challenge still has an enabled factor. The session transaction must own
   * this lock until its insert commits, so a disable cannot overtake a successful check.
   */
  async lockEnabledFactor(userId: string): Promise<boolean> {
    return await this.repo.lockEnabledFactor(userId);
  }

  /** Spends the challenge `id`; false means another request already completed it. */
  async consume(id: string, now: Date = new Date()): Promise<boolean> {
    return await this.repo.consumeChallenge(id, now);
  }
}

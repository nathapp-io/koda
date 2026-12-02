import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type {
  TwoFactorChallenge,
  TwoFactorChallengeIssueOptions,
  TwoFactorChallengeStore,
} from '@nathapp/nestjs-auth-2fa';
import { PrismaTwoFactorRepository, type TwoFactorChallengeRow } from './prisma-two-factor.repository';

/**
 * Which step of a sign-in a challenge belongs to. The route that claims it chooses the kind, never the
 * client, and a challenge of one kind is refused on the other kind's route.
 */
export type ChallengeKind = 'signIn' | 'enrollment';

/** How long a sign-in may stay between its password step and its code step. */
export const CHALLENGE_TTL_SECONDS = 300;
/** How many times one challenge may present a code before it is burnt; the sixth attempt answers like an expiry. */
export const MAX_CHALLENGE_ATTEMPTS = 5;
/** The token's length before base64url encoding, and what makes guessing one infeasible. */
const CHALLENGE_TOKEN_BYTES = 32;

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
 * The `enrollment` column `kind` names, or null for a kind this store does not issue.
 *
 * The column keeps its boolean and its name (no migration): the core contract's `kind` is a string, so
 * the mapping lives here rather than in the schema.
 */
function enrollmentOfKind(kind: string): boolean | null {
  if (kind === 'signIn') return false;
  if (kind === 'enrollment') return true;
  return null;
}

/** The kind the claimed row stores: a row minted for `enrollment` is still an enrollment challenge. */
function kindOfEnrollment(enrollment: boolean): ChallengeKind {
  return enrollment ? 'enrollment' : 'signIn';
}

/**
 * account-2fa — the sign-in challenge: what the server remembers between the password step and the code
 * step, and the only thing that lets the second step issue a session.
 *
 * This is the core `TwoFactorChallengeStore` (library 4.9), so the library's guards and stores accept it
 * without an adapter. koda's row keeps its `enrollment` boolean and its `passwordFingerprint` column, and
 * this class is the only place that translates the core vocabulary: `kind` <-> `enrollment`, and
 * `binding` <-> `passwordFingerprint`.
 *
 * The token is 32 random bytes, handed to the client in the challenge response and stored as
 * `sha256(token)`, so a leaked table row is not a sign-in. `claimAttempt` and `consume` are single
 * conditional statements in `PrismaTwoFactorRepository`: the attempt budget and the single use are
 * decided by the database, never by a read followed by a write.
 *
 * The optional `now` on each method is koda's, for tests that pin expiry; the interface does not have it.
 */
@Injectable()
export class PrismaTwoFactorChallengeStore implements TwoFactorChallengeStore {
  constructor(private readonly repo: PrismaTwoFactorRepository) {}

  /**
   * Creates the challenge of `userId` and answers the token in the clear, once.
   *
   * `binding` is the password fingerprint of the account's stored hash, which the password step just
   * verified; `kind` names which routes may claim it. Both are refused before anything is stored: a kind
   * this store does not issue would be minted as an unusable row, and a challenge without a binding could
   * never be fenced against a password change.
   */
  async issue(
    userId: string,
    options: TwoFactorChallengeIssueOptions,
    now: Date = new Date(),
  ): Promise<{ token: string; expiresAt: Date }> {
    const enrollment = enrollmentOfKind(options.kind);
    if (enrollment === null) {
      throw new TypeError(`unsupported two-factor challenge kind: ${options.kind}`);
    }
    if (typeof options.binding !== 'string' || options.binding.length === 0) {
      throw new TypeError('a two-factor challenge needs the password binding it was issued for');
    }

    const token = randomBytes(CHALLENGE_TOKEN_BYTES).toString('base64url');
    const expiresAt = new Date(now.getTime() + options.ttlSeconds * 1000);
    await this.repo.createChallenge({
      userId,
      tokenHash: hashChallengeToken(token),
      passwordFingerprint: options.binding,
      enrollment,
      expiresAt,
    });
    return { token, expiresAt };
  }

  /**
   * Counts one attempt against the presented token and answers the challenge, or null when the token is
   * unknown, expired, already consumed, of the other kind, or out of attempts — all five are one refusal,
   * so a client that guesses learns nothing about which it hit.
   */
  async claimAttempt(
    token: string,
    kind: string,
    maxAttempts: number,
    now: Date = new Date(),
  ): Promise<TwoFactorChallenge | null> {
    const enrollment = enrollmentOfKind(kind);
    // An absent or empty token is not hashed: the empty string has a perfectly valid sha256, and matching
    // it would claim whatever row happened to be stored under that hash.
    if (enrollment === null || token.length === 0) return null;

    const row = await this.repo.claimChallengeAttempt(
      hashChallengeToken(token),
      enrollment,
      now,
      maxAttempts,
    );
    return row === null ? null : this.toChallenge(row);
  }

  /**
   * Re-proves that a sign-in challenge still has an enabled factor. The session transaction must own
   * this lock until its insert commits, so a disable cannot overtake a successful check. Not part of the
   * core contract: it is koda's session fence.
   */
  async lockEnabledFactor(userId: string): Promise<boolean> {
    return await this.repo.lockEnabledFactor(userId);
  }

  /** Spends the challenge `id`; false means another request already completed it. */
  async consume(id: string, now: Date = new Date()): Promise<boolean> {
    return await this.repo.consumeChallenge(id, now);
  }

  /** The core challenge a claimed row describes: the row's kind and its fingerprint as the binding. */
  private toChallenge(row: TwoFactorChallengeRow): TwoFactorChallenge {
    return {
      id: row.id,
      userId: row.userId,
      kind: kindOfEnrollment(row.enrollment),
      binding: row.passwordFingerprint,
      attempts: row.attempts,
      expiresAt: row.expiresAt,
    };
  }
}

import { Injectable } from '@nestjs/common';
import { bookkeeping } from '../../action-context/audit-coverage';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import { type ChallengeOwner, type NewPasskey, type PasskeyRow, PrismaPasskeyRepository, type StoredPasskey } from './prisma-passkey.repository';

export type { ChallengeOwner, NewPasskey, PasskeyRow, StoredPasskey } from './prisma-passkey.repository';

/** The most passkeys one account holds. */
export const MAX_PASSKEYS_PER_USER = 20;

/** How long a passkey challenge lives. */
export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60_000;

/**
 * Whether an id a client sent can be looked up at all. PostgreSQL refuses text with a NUL with an error, so without
 * this check a malformed id is a 500 instead of the "not found" it is.
 */
function isStorable(id: string): boolean {
  return !id.includes(String.fromCharCode(0));
}

@Injectable()
export class PasskeyStore {
  constructor(private readonly repo: PrismaPasskeyRepository) {}

  /** Stores a challenge for 5 minutes and removes expired ones (the sign-in options route is public). */
  issueChallenge(owner: ChallengeOwner, challenge: string, now: Date): Promise<{ id: string; expiresAt: Date }> {
    return bookkeeping('auth.passkey-challenge', async () => {
      await this.repo.deleteExpiredChallenges(now);
      return this.repo.insertChallenge(owner, challenge, new Date(now.getTime() + PASSKEY_CHALLENGE_TTL_MS));
    });
  }

  /** Spends the challenge and answers its value, or null. */
  async consumeChallenge(id: string, owner: ChallengeOwner, now: Date): Promise<string | null> {
    if (!isStorable(id)) return null;
    return bookkeeping('auth.passkey-challenge', () => this.repo.deleteChallenge(id, owner, now));
  }

  /** Credential ids of the account's passkeys, oldest first (the registration exclusion list). */
  credentialIdsOf(userId: string): Promise<string[]> {
    return this.repo.credentialIdsOf(userId);
  }

  /** The passkey with this credential id, or null. */
  async findByCredentialId(credentialId: string): Promise<StoredPasskey | null> {
    if (!isStorable(credentialId)) return null;
    return this.repo.findByCredentialId(credentialId);
  }

  /** Compare-and-set of counter and lastUsedAt; answers rows changed. Call inside the caller's transaction. */
  advanceCounter(id: string, expected: number, next: number, now: Date): Promise<number> {
    return this.repo.advanceCounter(id, expected, next, now);
  }

  /** The same compare-and-set for a passkey that only proved who is present: no session follows it. */
  recordStepUp(id: string, expected: number, next: number, now: Date): Promise<number> {
    return bookkeeping('auth.passkey-step-up', () => this.repo.advanceCounter(id, expected, next, now));
  }

  countByUser(userId: string): Promise<number> {
    return this.repo.countByUser(userId);
  }

  /** The account's passkeys, oldest first, public fields only. */
  listByUser(userId: string): Promise<PasskeyRow[]> {
    return this.repo.listByUser(userId);
  }

  /** The account's own passkey (id and name), or null: another user's key looks the same as a missing one. */
  async findOwned(userId: string, id: string): Promise<{ id: string; name: string } | null> {
    if (!isStorable(id)) return null;
    return this.repo.findOwned(userId, id);
  }

  /** Deletes the account's own passkey; answers how many rows went. Call inside the caller's transaction. */
  async deleteOwned(userId: string, id: string): Promise<number> {
    if (!isStorable(id)) return 0;
    return this.repo.deleteOwned(userId, id);
  }

  /** Administrative removal: deletes every passkey of the account; answers how many went. Call inside the caller's transaction. */
  deleteAllForUser(userId: string): Promise<number> {
    return this.repo.deleteAllForUser(userId);
  }

  /** Deletes the account's open registration and step-up challenges. Call inside the caller's transaction. */
  deleteChallengesOf(userId: string): Promise<number> {
    return this.repo.deleteChallengesOf(userId);
  }

  /** Inserts a passkey; a credential id that is already stored is a 409. Call inside the caller's transaction. */
  async insert(input: NewPasskey): Promise<PasskeyRow> {
    try {
      return await this.repo.insertPasskey(input);
    } catch (error) {
      if (isUniqueViolation(error, 'credentialId')) throw new ConflictAppException({}, 'auth.passkeyAlreadyRegistered');
      throw error;
    }
  }
}

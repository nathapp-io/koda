import { Injectable } from '@nestjs/common';
import { bookkeeping } from '../../action-context/audit-coverage';
import { type ChallengeOwner, PrismaPasskeyRepository } from './prisma-passkey.repository';

export type { ChallengeOwner } from './prisma-passkey.repository';

/** How long a passkey challenge lives. */
export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60_000;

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
  consumeChallenge(id: string, owner: ChallengeOwner, now: Date): Promise<string | null> {
    return bookkeeping('auth.passkey-challenge', () => this.repo.deleteChallenge(id, owner, now));
  }
}

import { Injectable } from '@nestjs/common';
import { TotpReplayStore } from '@nathapp/nestjs-auth-2fa';
import { bookkeeping } from '../../action-context/audit-coverage';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import { PrismaTwoFactorRepository } from './prisma-two-factor.repository';

/**
 * account-2fa US-001 — the cross-process TOTP replay store.
 *
 * `OtpLibTwoFactorAuthProvider` claims `sha256(secret):step` once per accepted 30-second step. The library
 * default is per-provider memory, which a second API instance would not see; this store makes the claim a
 * row, so one code cannot be used twice anywhere.
 *
 * `consume` is deliberately not wrapped in a transaction: a unique violation aborts the enclosing
 * transaction, and here it is the expected answer ("already used"), so the delete and the insert run as
 * two ordinary statements. The insert is the atomic step — Postgres decides who wins the race.
 */
@Injectable()
export class PrismaTotpReplayStore extends TotpReplayStore {
  constructor(private readonly repo: PrismaTwoFactorRepository) {
    super();
  }

  async consume(key: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    // Both statements are bookkeeping: a verification route writes this row and records no audit entry,
    // so the reason keeps the entry point's scope check from refusing it as an unaudited write.
    return await bookkeeping('auth.two-factor-verify', async () => {
      await this.repo.deleteExpiredReplayClaim(key, new Date(now));
      try {
        await this.repo.insertReplayClaim(key, new Date(now + ttlMs));
        return true;
      } catch (error) {
        // A claim already present is the replay the store exists to refuse. Anything else (a dead
        // connection, a missing table) must propagate so verification fails closed.
        if (isUniqueViolation(error, 'key')) return false;
        throw error;
      }
    });
  }
}

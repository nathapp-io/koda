import { Injectable } from '@nestjs/common';
import { TotpReplayStore } from '@nathapp/nestjs-auth-2fa';
import {
  currentContext,
  runWithActionContext,
  type ActionContextInput,
} from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import { PrismaTwoFactorRepository } from './prisma-two-factor.repository';

/**
 * The context a claim opens when it has none to inherit: a system component with no principal of its own.
 * `anonymous` is the id the context guard already knows for a write that belongs to nobody in particular.
 */
const CONTEXTLESS_CLAIM_CONTEXT: ActionContextInput = {
  actor: { type: 'SYSTEM', id: 'anonymous' },
  origin: 'rest',
};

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
 *
 * The claim is written from inside a guard, which runs before the interceptor that opens the request's
 * action context, and a write with no action context is refused in test and dev (two-factor core-guard
 * US-002). So the store opens one itself when the caller has none, and keeps the caller's when it has one —
 * a verification made inside a request stays attributed to the user making it.
 */
@Injectable()
export class PrismaTotpReplayStore extends TotpReplayStore {
  constructor(private readonly repo: PrismaTwoFactorRepository) {
    super();
  }

  async consume(key: string, ttlMs: number): Promise<boolean> {
    if (currentContext() !== undefined) return await claim(this.repo, key, ttlMs);

    return await runWithActionContext(CONTEXTLESS_CLAIM_CONTEXT, async () => await claim(this.repo, key, ttlMs));
  }
}

/**
 * One claim: the expired row first, then the insert that decides the race.
 *
 * Both statements are bookkeeping: a verification route writes this row and records no audit entry, so the
 * reason keeps the entry point's scope check from refusing it as an unaudited write.
 */
async function claim(repo: PrismaTwoFactorRepository, key: string, ttlMs: number): Promise<boolean> {
  const now = Date.now();
  return await bookkeeping('auth.two-factor-verify', async () => {
    await repo.deleteExpiredReplayClaim(key, new Date(now));
    try {
      await repo.insertReplayClaim(key, new Date(now + ttlMs));
      return true;
    } catch (error) {
      // A claim already present is the replay the store exists to refuse. Anything else (a dead
      // connection, a missing table) must propagate so verification fails closed.
      if (isUniqueViolation(error, 'key')) return false;
      throw error;
    }
  });
}

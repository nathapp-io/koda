import { Injectable } from '@nestjs/common';
import type { IPrincipal } from '@nathapp/nestjs-auth';
import {
  generateRecoveryCodes,
  hashRecoveryCode,
  type TwoFactorRecoveryStore,
} from '@nathapp/nestjs-auth-2fa';
import { runWithActionContext } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { PrismaTwoFactorRepository } from './prisma-two-factor.repository';

/**
 * account-2fa US-002/US-003 — the recovery codes a user prints once and presents instead of a TOTP code.
 *
 * The plaintext exists only in the answer that generated it: the stored rows keep
 * `hashRecoveryCode(code)` and nothing else. Counting needs no key, because counting hashes needs no
 * decryption — a user with 2FA off simply has no codes.
 *
 * The format and the hash are the library's (`@nathapp/nestjs-auth-2fa`): the same `XXXXX-XXXXX` base32
 * codes, stored as the sha256 hex of their normalized value. Two-factor core-guard US-002 made that the
 * library's contract (`TwoFactorRecoveryStore`) rather than a local one, so a code issued before the swap
 * still verifies and a future library fix reaches koda without a second implementation here.
 *
 * `replace` writes nothing of its own: it hands the repository the hashes inside the caller's
 * transaction, so a replacement that fails rolls back with the enable (US-003) or the regeneration
 * (US-004) that asked for it.
 */
@Injectable()
export class RecoveryCodeService implements TwoFactorRecoveryStore {
  constructor(private readonly repo: PrismaTwoFactorRepository) {}

  /** The number of recovery codes of `userId` that are still unused. */
  async remaining(userId: string): Promise<number> {
    return await this.repo.countUnusedRecoveryCodes(userId);
  }

  /**
   * Replaces the recovery codes of `userId` with ten new ones and answers them in the clear.
   *
   * The caller owns the transaction (and the audit entry that commits with it), so this method is the
   * generate-hash-store step and nothing else. A failed write propagates: a code the client never
   * receives is the only outcome that cannot leave an unusable printed set behind.
   *
   * `preserveCodeHash` is the regeneration path's (US-004): the row of the recovery code that authorized
   * the request keeps its `usedAt`, so the record that a code was spent outlives the set it came from.
   */
  async replace(userId: string, preserveCodeHash?: string): Promise<string[]> {
    const codes = generateRecoveryCodes();
    // Mapped through a lambda on purpose: `hashRecoveryCode` takes an optional hasher second argument, and
    // `Array.map` would hand it the index.
    await this.repo.replaceRecoveryCodes(userId, codes.map((code) => hashRecoveryCode(code)), preserveCodeHash);
    return codes;
  }

  /**
   * Spends one recovery code of `user`, answering whether this call is the one that spent it.
   *
   * This is the library's `TwoFactorRecoveryStore.consume`: its force guard calls it from *inside* a guard,
   * and guards run before the interceptor that opens the request's action context. The consume is a write
   * (`{ userId, codeHash, usedAt: null }` → `usedAt`), and a write with no action context is refused in test
   * and dev, so the store opens the caller's context here. It is bookkeeping rather than an audited action
   * (spec §"US-004 only: auditing a recovery-code use"), so the reason keeps it out of the scope tally
   * instead of forcing a misleading audit entry.
   *
   * A principal with no id is no user to spend a code for: the answer is "not accepted" and the repository
   * is never reached.
   *
   * Single use is decided by the update, not by a read before it (`consumeRecoveryCode`): true means the
   * row was unused and this request marked it used, false means the code was already used, unknown, or
   * another account's — three cases a caller must not tell apart.
   */
  async consume(user: IPrincipal, code: string): Promise<boolean> {
    const userId = user.id;
    if (userId === undefined) return false;

    return await runWithActionContext({ actor: { type: 'USER', id: userId }, origin: 'rest' }, () =>
      bookkeeping('auth.two-factor-verify', () => this.repo.consumeRecoveryCode(userId, hashRecoveryCode(code))),
    );
  }
}

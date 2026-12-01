import { Injectable } from '@nestjs/common';
import { generateRecoveryCodes, hashRecoveryCode } from './recovery-codes';
import { PrismaTwoFactorRepository } from './prisma-two-factor.repository';

/**
 * account-2fa US-002/US-003 — the recovery codes a user prints once and presents instead of a TOTP code.
 *
 * The plaintext exists only in the answer that generated it: the stored rows keep
 * `hashRecoveryCode(code)` and nothing else. Counting needs no key, because counting hashes needs no
 * decryption — a user with 2FA off simply has no codes.
 *
 * `replace` writes nothing of its own: it hands the repository the hashes inside the caller's
 * transaction, so a replacement that fails rolls back with the enable (US-003) or the regeneration
 * (US-004) that asked for it.
 */
@Injectable()
export class RecoveryCodeService {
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
    await this.repo.replaceRecoveryCodes(userId, codes.map(hashRecoveryCode), preserveCodeHash);
    return codes;
  }

  /**
   * Spends one recovery code of `userId`, answering whether this call is the one that spent it.
   *
   * Single use is decided by the update, not by a read before it (`consumeRecoveryCode`): true means the
   * row was unused and this request marked it used, false means the code was already used, unknown, or
   * another account's — three cases a caller must not tell apart.
   */
  async consume(userId: string, code: string): Promise<boolean> {
    return await this.repo.consumeRecoveryCode(userId, hashRecoveryCode(code));
  }
}

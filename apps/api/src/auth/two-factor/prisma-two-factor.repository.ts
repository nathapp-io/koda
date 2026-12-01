import { Inject, Injectable } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import {
  AbstractPrismaRepository,
  PrismaClientLike,
  PrismaModelDelegate,
  PrismaService,
} from '@nathapp/nestjs-prisma';
import { PrismaClient, TotpReplayClaim as TotpReplayClaimModel } from '../../generated/prisma/client';

/** One claimed TOTP step: the key is `sha256(secret):step`, and `expiresAt` bounds how long it blocks a replay. */
export interface TotpReplayClaimDomain {
  key: string;
  expiresAt: Date;
}

/** What the setting provider needs from a `UserTwoFactor` row: the sealed secret and whether 2FA is on. */
export interface TwoFactorSettingRow {
  secretEncrypted: string;
  enabledAt: Date | null;
}

/**
 * The outcome of a pending-setup write: `'written'` when the new secret is the stored pending one, and
 * `'enabled'` when 2FA is on for the account, so nothing was written.
 */
export type PendingSettingWrite = 'written' | 'enabled';

/**
 * account-2fa US-001 — the only place that touches the four two-factor tables.
 *
 * The base model is the replay claim, so `create` (through the transaction manager's client) is the
 * insert that `PrismaTotpReplayStore` turns into a claim. The row is keyed by `key`, not `id`, so the
 * inherited `findById`/`update`/`delete` do not address it; the model-specific statements below are the
 * escape hatches that do.
 *
 * Module-private: `TwoFactorStoreModule` exports it only so `TwoFactorAuthModule.registerAsync`'s factory
 * can reach the store, never as a consumer contract (spec §"US-001").
 */
@Injectable()
export class PrismaTwoFactorRepository extends AbstractPrismaRepository<
  TotpReplayClaimDomain,
  TotpReplayClaimModel,
  string
> {
  constructor(
    @Inject(TRANSACTION_MANAGER) tx: ITransactionManager,
    private readonly prisma: PrismaService<PrismaClient>,
  ) {
    super(tx);
  }

  private get db() {
    return this.prisma.client;
  }

  protected modelDelegate(client: PrismaClientLike): PrismaModelDelegate<TotpReplayClaimModel, string> {
    return (client as unknown as Record<string, PrismaModelDelegate<TotpReplayClaimModel, string>>)[
      'totpReplayClaim'
    ];
  }

  protected toDomain(model: TotpReplayClaimModel): TotpReplayClaimDomain {
    return { key: model.key, expiresAt: model.expiresAt };
  }

  protected toPersistenceCreate(domain: TotpReplayClaimDomain) {
    return { key: domain.key, expiresAt: domain.expiresAt };
  }

  protected toPersistenceUpdate(patch: Partial<TotpReplayClaimDomain>) {
    return { ...patch };
  }

  /**
   * Deletes the claim row for `key` once it has expired. A row still in the future is left alone, and the
   * insert that follows is then the one that reports the collision.
   */
  async deleteExpiredReplayClaim(key: string, now: Date): Promise<number> {
    const { count } = await this.db.totpReplayClaim.deleteMany({
      where: { key, expiresAt: { lte: now } },
    });
    return count;
  }

  /** Inserts the claim for `key`; a duplicate key surfaces as a unique violation, which the store maps. */
  async insertReplayClaim(key: string, expiresAt: Date): Promise<void> {
    await this.create({ key, expiresAt });
  }

  /** The stored 2FA row of `userId`, or null when the user never started a setup. */
  async findSetting(userId: string): Promise<TwoFactorSettingRow | null> {
    return await this.db.userTwoFactor.findUnique({
      where: { userId },
      select: { secretEncrypted: true, enabledAt: true },
    });
  }

  /**
   * Writes the pending enrollment of `userId`, answering whether it was written.
   *
   * The enabled-state decision and the write are one step, because two statements would leave a window in
   * which a concurrent enable completes and this write then clears `enabledAt` and replaces the secret the
   * user's authenticator is already enrolled with. The replacement is therefore a conditional update on
   * `enabledAt IS NULL`: a row an enable completed in the meantime matches nothing and is left untouched,
   * and `'enabled'` is the answer.
   *
   * A row is created only when no pending row matched. If a row appears between the update and the create
   * (a racing setup, or an enable that just completed), the failed insert is read back rather than retried
   * blindly: an enabled row answers `'enabled'`, a pending one is replaced like any second setup, and any
   * other insert failure (a deleted user, a dead connection) propagates.
   */
  async writePendingSetting(userId: string, secretEncrypted: string): Promise<PendingSettingWrite> {
    const replaced = await this.db.userTwoFactor.updateMany({
      where: { userId, enabledAt: null },
      data: { secretEncrypted },
    });
    if (replaced.count > 0) return 'written';

    try {
      await this.db.userTwoFactor.create({ data: { userId, secretEncrypted, enabledAt: null } });
      return 'written';
    } catch (error) {
      const row = await this.findSetting(userId);
      if (row === null) throw error;
      if (row.enabledAt !== null) return 'enabled';

      const retried = await this.db.userTwoFactor.updateMany({
        where: { userId, enabledAt: null },
        data: { secretEncrypted },
      });
      return retried.count > 0 ? 'written' : 'enabled';
    }
  }

  /** Deletes the user's factor, every recovery code, and pending sign-in challenges as one unit of work. */
  async clearForDisable(userId: string): Promise<void> {
    await this.db.twoFactorChallenge.deleteMany({ where: { userId, consumedAt: null } });
    await this.db.twoFactorRecoveryCode.deleteMany({ where: { userId } });
    await this.db.userTwoFactor.deleteMany({ where: { userId } });
  }

  /** How many recovery codes of `userId` are still unused. */
  async countUnusedRecoveryCodes(userId: string): Promise<number> {
    return await this.db.twoFactorRecoveryCode.count({ where: { userId, usedAt: null } });
  }

  /**
   * Marks the pending enrollment of `userId` complete and answers how many rows it changed.
   *
   * The condition is the decision, exactly as `writePendingSetting`'s is: two enables that both read a
   * pending row may both present a valid code, and only the caller whose update matched an
   * `enabledAt IS NULL` row may go on to issue recovery codes. Zero means another enable won and this
   * one must answer 409 without touching what the winner wrote.
   */
  async enablePendingSetting(userId: string): Promise<number> {
    const { count } = await this.db.userTwoFactor.updateMany({
      where: { userId, enabledAt: null },
      data: { enabledAt: new Date() },
    });
    return count;
  }

  /**
   * Replaces every recovery code of `userId` with `codeHashes`, in the caller's transaction.
   *
   * The delete is what makes a replacement a replacement: a code from the set the account printed before
   * must stop working the moment the new set exists, and the unique `(userId, codeHash)` constraint would
   * refuse a reissued hash that an old row still holds. `createMany` is a single statement, so the whole
   * set lands or none of it does.
   *
   * `preserveCodeHash` is the regeneration path's one exception (US-004): the row of the recovery code that
   * authorized the request is kept, so its `usedAt` stays on record instead of the evidence a code was
   * spent disappearing with the set it belonged to. Only a *used* row is kept — a row that is still unused
   * is deleted like every other old code, so after a regeneration exactly the ten returned codes are usable.
   */
  async replaceRecoveryCodes(
    userId: string,
    codeHashes: readonly string[],
    preserveCodeHash?: string,
  ): Promise<void> {
    const keep = preserveCodeHash === undefined ? undefined : { codeHash: preserveCodeHash, usedAt: { not: null } };
    await this.db.twoFactorRecoveryCode.deleteMany({
      where: keep === undefined ? { userId } : { userId, NOT: keep },
    });
    await this.db.twoFactorRecoveryCode.createMany({
      data: codeHashes.map((codeHash) => ({ userId, codeHash })),
    });
  }

  /**
   * Marks the unused recovery code `codeHash` of `userId` used, answering whether this caller was the one
   * that changed it.
   *
   * One conditional statement is the whole single-use guarantee (US-004): two concurrent requests
   * presenting the same code both match `usedAt IS NULL` only if neither has committed yet, and Postgres
   * makes the second wait for the first and then re-evaluate its condition against the committed row. Only
   * the caller whose statement counted a row may go on, so exactly one of them consumes the code.
   */
  async consumeRecoveryCode(userId: string, codeHash: string): Promise<boolean> {
    const { count } = await this.db.twoFactorRecoveryCode.updateMany({
      where: { userId, codeHash, usedAt: null },
      data: { usedAt: new Date() },
    });
    return count > 0;
  }
}

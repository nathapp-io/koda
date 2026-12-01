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
}

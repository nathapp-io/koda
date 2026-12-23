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
 * A claimed sign-in (or enrollment) challenge: the row every authenticated step after the password reads.
 * The token itself is never stored — `tokenHash` is what a presented token is looked up by.
 */
export interface TwoFactorChallengeRow {
  id: string;
  userId: string;
  passwordFingerprint: string;
  enrollment: boolean;
  attempts: number;
  expiresAt: Date;
}

/** How long past its expiry a challenge row is kept before a later challenge insert removes it. */
const CHALLENGE_PURGE_GRACE_MS = 3_600_000;

/** The columns a challenge insert names; `attempts`, `consumedAt` and `createdAt` keep their defaults. */
export interface TwoFactorChallengeInsert {
  userId: string;
  tokenHash: string;
  passwordFingerprint: string;
  enrollment: boolean;
  expiresAt: Date;
}

/** The instance-wide security setting: one row, id `default`, absent until the first write. */
export interface InstanceSecuritySettingRow {
  requireTwoFactor: boolean;
  /**
   * The instance MCP host allowlist (thread-mcp US-002), as the JSON column stores it: the service
   * narrows it rather than trusting the column, which any writer could have left in another shape.
   */
  mcpPrivateHosts: unknown;
  /** Whether a passkey sign-in must verify the person. */
  requirePasskeyVerification: boolean;
}

/** The single row's primary key. Also the `resourceId` its audit entry names. */
export const INSTANCE_SECURITY_SETTING_ID = 'default';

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
   * Deletes every claim row that has expired, the claiming key's own included. A row still in the future is
   * left alone, and the insert that follows is then the one that reports the collision.
   *
   * Pre-release review R7: a claim key carries its TOTP time step, which never repeats, so deleting only the
   * claiming key's row removed nothing and the table grew with every accepted code. An expired claim blocks
   * nothing, so every claim sweeps them all (indexed on `expiresAt`, and the live set is one window wide).
   */
  async deleteExpiredReplayClaims(now: Date): Promise<number> {
    const { count } = await this.db.totpReplayClaim.deleteMany({
      where: { expiresAt: { lte: now } },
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

  /**
   * Takes the account row lock every two-factor write must hold before it touches a factor row (branch
   * fix B5/B7).
   *
   * Every row this repository writes carries a foreign key to `User`, so inserting one — the recovery
   * codes an activation or a regeneration stores — needs a KEY SHARE lock on the parent row, and a
   * concurrent `FOR UPDATE` hold on that row (an admin reset, the sign-in fence, a password write)
   * blocks it. Locking the user first therefore puts these paths in the order all of those already use:
   * user row, then the rows that hang off it. Factor row first would let an activation hold the factor
   * while its recovery-code insert waits for the user, and a reset hold the user while it waits for the
   * factor — the one pair Postgres answers by aborting a transaction.
   *
   * Nothing about the account is reported: the reads and conditional writes that follow answer whether
   * it still exists, and a deleted account cascades its factor away, so this call's whole job is the
   * lock. Called twice in one transaction (the enrollment path locks the user, then `enable` locks it
   * again) it is free: a transaction already holding a row lock acquires it again without waiting.
   */
  async lockUser(userId: string): Promise<void> {
    await this.db.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
  }

  /**
   * Session-issuance fence, called inside the session transaction after locking the user. The factor
   * row lock is held through the session insert/commit: disable either deletes first (false here), or
   * waits for this session to commit. A plain read would let disable commit between the check and insert.
   */
  async lockEnabledFactor(userId: string): Promise<boolean> {
    const rows = await this.db.$queryRaw<{ userId: string }[]>`
      SELECT "userId" FROM "UserTwoFactor"
      WHERE "userId" = ${userId} AND "enabledAt" IS NOT NULL FOR UPDATE`;
    return rows.length > 0;
  }

  /** Deletes the user's factor, every recovery code, and pending sign-in challenges as one unit of work. */
  async clearForDisable(userId: string): Promise<void> {
    // Take the factor lock before touching dependent auth state, matching the completion fence. A
    // consumed challenge is intentionally retained, so deleting challenges alone cannot fence sign-in.
    await this.db.userTwoFactor.deleteMany({ where: { userId } });
    await this.db.twoFactorChallenge.deleteMany({ where: { userId, consumedAt: null } });
    await this.db.twoFactorRecoveryCode.deleteMany({ where: { userId } });
  }

  /**
   * Stores one challenge row. The caller has already hashed the token; the plaintext never reaches here.
   *
   * Pre-release review R7: it first removes challenges that expired over {@link CHALLENGE_PURGE_GRACE_MS} ago,
   * consumed or not. An expired challenge can no longer be claimed, so it is inert; the grace keeps a row
   * that a request claimed just before its expiry until that request has consumed it. Without this, every
   * password step of a 2FA account left a row forever.
   */
  async createChallenge(input: TwoFactorChallengeInsert): Promise<void> {
    await this.db.twoFactorChallenge.deleteMany({
      where: { expiresAt: { lt: new Date(Date.now() - CHALLENGE_PURGE_GRACE_MS) } },
    });
    await this.db.twoFactorChallenge.create({ data: input });
  }

  /**
   * Counts one attempt against the challenge `tokenHash` and answers the row it belongs to, or null when
   * there was nothing to count an attempt on.
   *
   * The condition is the whole decision (spec §"TwoFactorChallengeStore"): one conditional update matches
   * only an unconsumed, unexpired challenge of this kind that still has attempts left, so two requests
   * presenting the same token cannot both be the fifth attempt, and a token of the other kind (an
   * enrollment challenge on a sign-in route) matches nothing. Postgres makes the second statement wait for
   * the first and re-evaluate its condition against the committed row, so the count is exact.
   */
  async claimChallengeAttempt(
    tokenHash: string,
    enrollment: boolean,
    now: Date,
    maxAttempts: number,
  ): Promise<TwoFactorChallengeRow | null> {
    const { count } = await this.db.twoFactorChallenge.updateMany({
      where: { tokenHash, enrollment, consumedAt: null, expiresAt: { gt: now }, attempts: { lt: maxAttempts } },
      data: { attempts: { increment: 1 } },
    });
    if (count === 0) return null;

    const row = await this.db.twoFactorChallenge.findUnique({
      where: { tokenHash },
      select: {
        id: true, userId: true, passwordFingerprint: true, enrollment: true, attempts: true, expiresAt: true,
      },
    });
    return row;
  }

  /**
   * Marks the challenge `id` consumed, answering whether this caller was the one that changed it. The
   * single conditional statement is the single-use guarantee: a second request presenting the same token
   * finds `consumedAt` already set and may not go on to issue a session.
   */
  async consumeChallenge(id: string, now: Date): Promise<boolean> {
    const { count } = await this.db.twoFactorChallenge.updateMany({
      where: { id, consumedAt: null },
      data: { consumedAt: now },
    });
    return count > 0;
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
   *
   * `secretEncrypted` is the secret the caller verified the presented code against, so the activation is
   * conditional on that enrollment still being the pending one (branch fix B3). A second setup may replace
   * the pending secret between the read that verified the code and this write; without the condition the
   * update would activate an authenticator different from the one the code proved, and hand out recovery
   * codes for an enrollment the account never completed. Zero rows then means the enrollment it verified
   * is gone, and the caller must refuse without touching the row that replaced it.
   */
  async enablePendingSetting(userId: string, secretEncrypted: string): Promise<number> {
    const { count } = await this.db.userTwoFactor.updateMany({
      where: { userId, enabledAt: null, secretEncrypted },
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
   *
   * The caller owns the transaction *and* the locks it takes first — the user row, then the factor row
   * (branch fix B5/B7): the delete only sees rows committed before its own statement, so two replacements
   * that both deleted before either inserted would leave both sets usable, and a replacement running next
   * to a disable could insert codes after the disable cleared them. Holding the `UserTwoFactor` row from
   * the lock to the commit — as `disable`, `clearForDisable` and the enable's own update do — serializes
   * all three, and the user row above it is the order a reset and the sign-in fence take, so this insert's
   * own key-share lock on the user can never be the wait that closes a cycle.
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

  /**
   * The instance security setting (US-007), or null when nothing was ever written. A missing row is
   * `requireTwoFactor: false`: neither migration inserts one, so a fresh installation has no row.
   */
  async findInstanceSecuritySetting(): Promise<InstanceSecuritySettingRow | null> {
    return await this.db.instanceSecuritySetting.findUnique({
      where: { id: INSTANCE_SECURITY_SETTING_ID },
      select: { requireTwoFactor: true, mcpPrivateHosts: true, requirePasskeyVerification: true },
    });
  }

  /**
   * Writes the instance security setting, creating the one row on the first write.
   *
   * An upsert, not an update-or-create: two admins toggling the setting at once both find no row and
   * both insert, and the loser would surface a primary-key violation for a write that is not in
   * conflict with anything the caller can see.
   */
  async writeInstanceSecuritySetting(requireTwoFactor: boolean): Promise<void> {
    await this.db.instanceSecuritySetting.upsert({
      where: { id: INSTANCE_SECURITY_SETTING_ID },
      create: { id: INSTANCE_SECURITY_SETTING_ID, requireTwoFactor },
      update: { requireTwoFactor },
    });
  }

  /**
   * Replaces the instance MCP host allowlist (thread-mcp US-002), creating the one row on the first
   * write. The same upsert as the setting above, and for the same reason.
   *
   * Only `mcpPrivateHosts` is named, in both branches, so a write to the allowlist neither reads nor
   * rewrites `requireTwoFactor`: the two settings share a row but not a write. The caller stores the
   * canonical, deduplicated list.
   */
  async writeMcpPrivateHosts(hosts: readonly string[]): Promise<void> {
    const value = [...hosts];
    await this.db.instanceSecuritySetting.upsert({
      where: { id: INSTANCE_SECURITY_SETTING_ID },
      create: { id: INSTANCE_SECURITY_SETTING_ID, mcpPrivateHosts: value },
      update: { mcpPrivateHosts: value },
    });
  }

  /** Writes the PIN rule for passkey sign-in; names only its own column, like the two writes above. */
  async writeRequirePasskeyVerification(requirePasskeyVerification: boolean): Promise<void> {
    await this.db.instanceSecuritySetting.upsert({
      where: { id: INSTANCE_SECURITY_SETTING_ID },
      create: { id: INSTANCE_SECURITY_SETTING_ID, requirePasskeyVerification },
      update: { requirePasskeyVerification },
    });
  }
}

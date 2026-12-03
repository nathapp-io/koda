import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  OtpLibTwoFactorAuthProvider,
  TwoFactorAuthProvider,
  hashRecoveryCode,
} from '@nathapp/nestjs-auth-2fa';
import { TwoFactorInvalidException, TwoFactorUnavailableException } from '@nathapp/nestjs-common';
import { bookkeeping } from '../../action-context/audit-coverage';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { decryptToken, encryptToken } from '../../common/utils/encryption.util';
import { ITwoFactorConfig, TWO_FACTOR_CFG } from '../../config/two-factor.config';
import type { TwoFactorEnableDto, TwoFactorSetupDto, TwoFactorStatusDto } from './dto/two-factor.dto';
import { InstanceSecurityService } from './instance-security.service';
import { twoFactorUnavailable } from './koda-two-factor-setting.provider';
import { PrismaTwoFactorRepository } from './prisma-two-factor.repository';
import { RecoveryCodeService } from './recovery-code.service';

/**
 * account-2fa US-002 — what the account page reads, and the pending enrollment it starts.
 *
 * The route-level refusals a caller must already have passed (a user principal with a session, a correct
 * password) live in the controller and in `CurrentPasswordGuard`; this service answers the state
 * questions and the other two refusals the spec pins on setup: no encryption key (503) and 2FA already on
 * (409). Enabling, disabling and recovery-code regeneration are US-003..US-005.
 *
 * The library's TOTP provider is the only source of a secret and of its QR code, so setup reads them from
 * it instead of carrying a second otplib configuration: the issuer, the secret length and the window are
 * the module's options (US-001) and the QR code therefore matches what verification accepts.
 */
@Injectable()
export class TwoFactorService {
  private readonly totp: OtpLibTwoFactorAuthProvider;
  private readonly logger = new Logger(TwoFactorService.name);

  constructor(
    private readonly repo: PrismaTwoFactorRepository,
    private readonly recoveryCodes: RecoveryCodeService,
    private readonly audit: AuditRecorder,
    @Inject(TWO_FACTOR_CFG) private readonly config: ITwoFactorConfig,
    private readonly instanceSecurity: InstanceSecurityService,
    provider: TwoFactorAuthProvider,
  ) {
    // The module registers TOTP only, so this never fires; it keeps `generateSecret`/`toKeyUri`/
    // `toDataUrl` — which the abstract provider does not declare — off a provider of another type.
    if (!(provider instanceof OtpLibTwoFactorAuthProvider)) {
      throw new Error('two-factor: the registered provider is not TOTP-based');
    }
    this.totp = provider;
  }

  /** Admin reset owns the transaction and its user.update audit; no independent writes or audit. */
  async clearForReset(userId: string): Promise<void> {
    await this.repo.clearForDisable(userId);
  }

  /** Whether 2FA is on for `userId`: a row exists and its enrollment completed. */
  async isEnabled(userId: string): Promise<boolean> {
    const row = await this.repo.findSetting(userId);
    return row !== null && row.enabledAt !== null;
  }

  /**
   * The account page's answer. `available` is a property of the server, not of the account, so it is the
   * only field that stays true when 2FA is off; a pending setup does not make `enabled` true, and the
   * codes a pending setup has not issued yet count as zero.
   *
   * `required` (US-007) is the instance setting, not the account's: it says the operator wants every
   * account to use a second factor, which is why the page shows it next to `enabled` rather than
   * deriving one from the other.
   */
  async status(userId: string): Promise<TwoFactorStatusDto> {
    const [enabled, recoveryCodesRemaining, required] = await Promise.all([
      this.isEnabled(userId),
      this.recoveryCodes.remaining(userId),
      this.instanceSecurity.requireTwoFactor(),
    ]);

    return { enabled, available: this.config.encryptionKey !== undefined, required, recoveryCodesRemaining };
  }

  /**
   * Starts (or restarts) a pending enrollment and answers the secret exactly once.
   *
   * The `enabled` check above is the fast path that avoids generating a secret for an account that already
   * has 2FA on; the decision belongs to the write, which replaces only a pending row. Whichever of the two
   * notices that a concurrent enable completed answers 409 without touching the enabled row (F1).
   *
   * The row write is bookkeeping: a pending secret is not an audited action, and the code that completes
   * the enrollment (US-003) records the audit entry instead.
   */
  async setup(userId: string, email: string): Promise<TwoFactorSetupDto> {
    const key = this.config.encryptionKey;
    if (key === undefined) throw twoFactorUnavailable();
    if (await this.isEnabled(userId)) throw twoFactorAlreadyEnabled();

    const secret = this.totp.generateSecret();
    const otpauthUrl = this.totp.toKeyUri(secret, email);
    const qrCodeDataUrl = await this.totp.toDataUrl(secret, email);

    const written = await bookkeeping('auth.two-factor-setup', () =>
      this.repo.writePendingSetting(userId, encryptToken(secret, key)),
    );
    if (written === 'enabled') throw twoFactorAlreadyEnabled();

    return { secret, otpauthUrl, qrCodeDataUrl };
  }

  /**
   * Completes the pending enrollment: proves the authenticator holds the secret, turns 2FA on and issues
   * the ten recovery codes.
   *
   * The pending row is read here rather than through the library's force guard, because that guard only
   * looks at settings whose `isSet` is true — a pending enrollment is exactly the one it ignores. The
   * code is verified against the decrypted pending secret, and a provider that throws (a replay-store
   * failure) propagates: a verification the server could not complete is not a wrong code.
   *
   * The three writes are one transaction with one audit entry, and the conditional `enabledAt` update is
   * the decision, not the read above it: two requests can both find a pending row and both present a
   * valid code from adjacent steps, and only the one whose update matched an `enabledAt IS NULL` row may
   * replace the recovery codes. The loser rolls back and answers 409, so the codes a client holds are
   * always the ones the winner stored.
   *
   * That update also carries the secret this code was verified against (branch fix B3): a second setup
   * that replaced the pending secret in between makes the update match nothing, and the activation is
   * refused instead of enabling an authenticator the presented code never proved.
   */
  async enable(userId: string, code: string | undefined): Promise<TwoFactorEnableDto> {
    const row = await this.repo.findSetting(userId);
    if (row === null) throw twoFactorNotSetUp();
    if (row.enabledAt !== null) throw twoFactorAlreadyEnabled();

    // A pending secret this server cannot open is an enrollment nobody can complete: fail closed with the
    // same 503 a setup answers, instead of verifying against nothing.
    const key = this.config.encryptionKey;
    if (key === undefined) throw twoFactorUnavailable();

    // An absent code never reaches the provider: `verify` pads what it is given to six digits, so an empty
    // string would be compared as `000000` and a code that happened to be that would be accepted. The
    // client gets the same 403 a wrong code does, because there is nothing else to say about it.
    if (typeof code !== 'string' || code.length === 0) throw new TwoFactorInvalidException();

    // Always awaited: the replay store answers through a promise, and an un-awaited one is truthy.
    const secret = decryptToken(row.secretEncrypted, key);
    if (!(await this.verifyOrUnavailable(code, secret))) throw new TwoFactorInvalidException();

    const recoveryCodes = await this.audit.audited(
      async () => {
        // The account row first, then the factor row (branch fix B7): the recovery codes this activation
        // stores need a key-share lock on the user row, and a reset — or the enrollment at sign-in, which
        // activates through this same method while holding that lock — holds it before it waits for the
        // factor. Factor row first would deadlock that pair.
        await this.repo.lockUser(userId);
        if ((await this.repo.enablePendingSetting(userId, row.secretEncrypted)) === 0) {
          throw await this.activationRefusal(userId);
        }
        return await this.recoveryCodes.replace(userId);
      },
      () => ({
        key: 'auth.twoFactor.manage',
        resourceType: 'user',
        resourceId: userId,
        projectId: null,
        summary: 'two-factor enabled',
      }),
    );

    return { recoveryCodes };
  }

  /**
   * Why a conditional activation changed no row (branch fix B3).
   *
   * Two things can make the update match nothing, and they answer differently. A row that is enabled now
   * means a concurrent enable won the race: 409 `twoFactorAlreadyEnabled`. Anything else — no row, or a
   * pending row holding a different secret than the one verified — means the enrollment this request
   * proved is no longer the pending one, so the client has to start setup again: 409 `twoFactorNotSetUp`.
   * Neither answer issues recovery codes, and the row the update did not match is left untouched.
   */
  private async activationRefusal(userId: string): Promise<ConflictAppException> {
    const row = await this.repo.findSetting(userId);
    return row !== null && row.enabledAt !== null ? twoFactorAlreadyEnabled() : twoFactorNotSetUp();
  }

  /**
   * Turns off 2FA without revoking any existing session (US-005).
   *
   * The controller's ordered password and factor guards have authorized this operation. Clearing the
   * factor, recovery codes, and unconsumed sign-in challenges, then recording the audit entry, all happen
   * in the same transaction so a failed audit cannot leave an account partially disabled.
   */
  async disable(userId: string): Promise<void> {
    await this.audit.audited(
      async () => await this.repo.clearForDisable(userId),
      () => ({
        key: 'auth.twoFactor.manage',
        resourceType: 'user',
        resourceId: userId,
        projectId: null,
        summary: 'two-factor disabled',
      }),
    );
  }

  /**
   * Replaces the account's recovery codes and answers the ten new ones in the clear (US-004).
   *
   * The route's guards have already decided the two things this method must not re-decide: the password
   * (`CurrentPasswordGuard`) and the second factor (`TwoFactorForceGuard`, which consumed a TOTP step or a
   * recovery code before the handler ran). What is left is the one transaction the spec asks for — the
   * replacement and its audit entry commit together, so a client never receives codes that a failed audit
   * rolled back.
   *
   * `recoveryCode` is the code the caller authorized with, if any: its row keeps its `usedAt` across the
   * replacement, so the record that the code was spent outlives the set it belonged to. Every other old
   * code is deleted, because all of them stopped working the moment this set exists.
   *
   * The replacement takes the account row lock and then the enabled factor's row lock, refusing when the
   * factor no longer matches (branch fix B5). The guards ran outside this transaction, so a disable or an
   * admin reset can commit between authorizing the request and replacing the codes; without the locks two
   * regenerations could both delete the old set before either inserts — leaving both sets usable under
   * READ COMMITTED — or a regeneration could insert codes after a disable cleared them. The order is the
   * one a reset, a disable and the sign-in fence already take (user row, then the factor row): the
   * recovery-code insert needs a key-share lock on the user row, so taking the factor row first would let
   * a concurrent reset hold the user row while it waits for that factor row — a deadlock Postgres answers
   * by aborting one of the two (branch fix B5).
   */
  async regenerateRecoveryCodes(userId: string, recoveryCode?: string): Promise<TwoFactorEnableDto> {
    const preserved = recoveryCode === undefined ? undefined : hashRecoveryCode(recoveryCode);

    const recoveryCodes = await this.audit.audited(
      async () => {
        await this.repo.lockUser(userId);
        if (!(await this.repo.lockEnabledFactor(userId))) throw twoFactorNotSetUp();
        return await this.recoveryCodes.replace(userId, preserved);
      },
      () => ({
        key: 'auth.twoFactor.manage',
        resourceType: 'user',
        resourceId: userId,
        projectId: null,
        summary: 'recovery codes regenerated',
      }),
    );

    return { recoveryCodes };
  }

  /**
   * #572: a provider error is not a wrong code. When the replay store cannot be reached, `verify` rejects;
   * answer 503/40009 ("try again later") the way the core force guard does since 4.10, instead of letting
   * it surface as a 500. A code the provider refuses still answers 403/40006 at the caller. Only the
   * error's message is logged: never the code or the secret.
   */
  private async verifyOrUnavailable(code: string, secret: string): Promise<boolean> {
    try {
      return await this.totp.verify(code, { secret });
    } catch (error) {
      this.logger.error(`Two-factor verification failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new TwoFactorUnavailableException();
    }
  }
}

/**
 * The 409 an enable answers when there is no enrollment to complete. It carries the i18n key
 * `auth.twoFactorNotSetUp`, whose `409` message is the text the client shows.
 */
function twoFactorNotSetUp(): ConflictAppException {
  return new ConflictAppException({}, 'auth.twoFactorNotSetUp');
}

/**
 * The 409 a setup answers when 2FA is already on. It carries the i18n key `auth.twoFactorAlreadyEnabled`,
 * whose `409` message is the text the client shows.
 */
function twoFactorAlreadyEnabled(): ConflictAppException {
  return new ConflictAppException({}, 'auth.twoFactorAlreadyEnabled');
}

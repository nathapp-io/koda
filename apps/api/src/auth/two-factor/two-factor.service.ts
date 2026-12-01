import { Inject, Injectable } from '@nestjs/common';
import {
  OtpLibTwoFactorAuthProvider,
  TwoFactorAuthProvider,
} from '@nathapp/nestjs-auth-2fa';
import { bookkeeping } from '../../action-context/audit-coverage';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { encryptToken } from '../../common/utils/encryption.util';
import { ITwoFactorConfig, TWO_FACTOR_CFG } from '../../config/two-factor.config';
import type { TwoFactorSetupDto, TwoFactorStatusDto } from './dto/two-factor.dto';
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

  constructor(
    private readonly repo: PrismaTwoFactorRepository,
    private readonly recoveryCodes: RecoveryCodeService,
    @Inject(TWO_FACTOR_CFG) private readonly config: ITwoFactorConfig,
    provider: TwoFactorAuthProvider,
  ) {
    // The module registers TOTP only, so this never fires; it keeps `generateSecret`/`toKeyUri`/
    // `toDataUrl` — which the abstract provider does not declare — off a provider of another type.
    if (!(provider instanceof OtpLibTwoFactorAuthProvider)) {
      throw new Error('two-factor: the registered provider is not TOTP-based');
    }
    this.totp = provider;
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
   */
  async status(userId: string): Promise<TwoFactorStatusDto> {
    const [enabled, recoveryCodesRemaining] = await Promise.all([
      this.isEnabled(userId),
      this.recoveryCodes.remaining(userId),
    ]);

    return { enabled, available: this.config.encryptionKey !== undefined, recoveryCodesRemaining };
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
}

/**
 * The 409 a setup answers when 2FA is already on. It carries the i18n key `auth.twoFactorAlreadyEnabled`,
 * whose `409` message is the text the client shows.
 */
function twoFactorAlreadyEnabled(): ConflictAppException {
  return new ConflictAppException({}, 'auth.twoFactorAlreadyEnabled');
}

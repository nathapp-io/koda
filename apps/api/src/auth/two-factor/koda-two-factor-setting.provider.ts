import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { AppException } from '@nathapp/nestjs-common';
import type { IPrincipal } from '@nathapp/nestjs-auth';
import { TwoFactorSetting, TwoFactorSettingProvider, TwoFactorType } from '@nathapp/nestjs-auth-2fa';
import { decryptToken } from '../../common/utils/encryption.util';
import { ITwoFactorConfig, TWO_FACTOR_CFG } from '../../config/two-factor.config';
import { PrismaTwoFactorRepository } from './prisma-two-factor.repository';

/**
 * The 503 both this story and the account endpoints answer when `TWO_FACTOR_ENCRYPTION_KEY` is unset.
 * It carries the i18n key `auth.twoFactorUnavailable`, so the message comes from `auth.json`.
 */
export function twoFactorUnavailable(): AppException {
  return new AppException(
    HttpStatus.SERVICE_UNAVAILABLE,
    {},
    'auth.twoFactorUnavailable',
    HttpStatus.SERVICE_UNAVAILABLE,
  );
}

/**
 * account-2fa US-001 — the library's view of a user's TOTP enrollment.
 *
 * The library never decrypts: it verifies the code against whatever `context.secret` holds, so the sealed
 * secret is opened here. A row with `enabledAt` null is a pending setup — the secret exists so enrollment
 * can be completed, but `isSet: false` keeps 2FA from counting as enabled.
 *
 * A row whose key can no longer be read fails closed: the 503 says "2FA is unavailable" instead of
 * silently reporting no factor, which would let a user with 2FA skip the second step.
 */
@Injectable()
export class KodaTwoFactorSettingProvider extends TwoFactorSettingProvider {
  constructor(
    private readonly repo: PrismaTwoFactorRepository,
    @Inject(TWO_FACTOR_CFG) private readonly config: ITwoFactorConfig,
  ) {
    super();
  }

  async getTwoFactorSettings(user: IPrincipal): Promise<TwoFactorSetting[]> {
    if (user.id === undefined) return [];

    const row = await this.repo.findSetting(user.id);
    if (row === null) return [];

    const key = this.config.encryptionKey;
    if (key === undefined) throw twoFactorUnavailable();

    return [
      {
        type: TwoFactorType.TOTP,
        isSet: row.enabledAt !== null,
        context: { secret: decryptToken(row.secretEncrypted, key) },
      },
    ];
  }
}

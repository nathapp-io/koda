import { validateUtil } from '@nathapp/nestjs-common';
import { registerAs } from '@nestjs/config';
import { IsOptional, IsString } from 'class-validator';

export const TWO_FACTOR_CFG = 'twoFactor';

export interface ITwoFactorConfig {
  /**
   * AES-256-GCM master key (64 hex characters) that seals the stored TOTP secrets.
   *
   * Unset means 2FA is off: enrollment refuses with 503 `auth.twoFactorUnavailable`, and a user who
   * already has a `UserTwoFactor` row fails closed the same way (spec §"Failure Handling"). The API
   * still boots, so a deployment can enable the key without a code change.
   */
  encryptionKey: string | undefined;
}

export class TwoFactorConfigSchema {
  @IsOptional()
  @IsString()
  TWO_FACTOR_ENCRYPTION_KEY: string;
}

export const twoFactorConfig = registerAs(TWO_FACTOR_CFG, (): ITwoFactorConfig => {
  validateUtil(process.env, TwoFactorConfigSchema);
  return {
    encryptionKey: process.env['TWO_FACTOR_ENCRYPTION_KEY'],
  };
});

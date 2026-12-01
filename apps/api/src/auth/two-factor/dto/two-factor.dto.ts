import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';

/**
 * account-2fa US-002 — the account 2FA request and response bodies.
 *
 * `password` carries no `@IsNotEmpty()`: a missing one must answer the guard's 403
 * `auth.currentPasswordWrong`, not a field validation 400, so only the type is pinned. `@IsOptional()` +
 * `@IsString()` also keep the field on the whitelisted body the handler receives.
 */
export class TwoFactorSetupRequestDto {
  @ApiProperty({
    description: 'The account password that confirms the change',
    required: false,
    type: String,
  })
  @IsOptional()
  @IsString()
  password?: string;
}

/** Whether this account has 2FA, whether the server can offer it, and how many codes are left. */
export class TwoFactorStatusDto {
  @ApiProperty({ description: 'Whether two-factor authentication is on for this account' })
  enabled!: boolean;

  @ApiProperty({ description: 'Whether this server can offer two-factor authentication' })
  available!: boolean;

  @ApiProperty({ description: 'How many unused recovery codes the account has' })
  recoveryCodesRemaining!: number;
}

/** A pending enrollment: the shared secret, the authenticator URI and its QR code. */
export class TwoFactorSetupDto {
  @ApiProperty({ description: 'The base32 TOTP secret, shown once during setup' })
  secret!: string;

  @ApiProperty({ description: 'The otpauth:// URI an authenticator app scans' })
  otpauthUrl!: string;

  @ApiProperty({ description: 'The QR code of that URI as a PNG data URL' })
  qrCodeDataUrl!: string;
}

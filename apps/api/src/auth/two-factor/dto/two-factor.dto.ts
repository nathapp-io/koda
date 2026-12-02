import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';
import { AuthResponseDto } from '../../dto/auth-response.dto';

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

/** The password step succeeded; no session exists until the challenge is completed. */
export class TwoFactorChallengeDto {
  @ApiProperty({ type: Boolean, enum: [true], description: 'A second sign-in step is required' })
  twoFactorRequired!: true;

  @ApiProperty({ description: 'Whether enrollment is required before completing sign-in' })
  enrollmentRequired!: boolean;

  @ApiProperty({ description: 'Single-use five-minute challenge token' })
  challengeToken!: string;

  @ApiProperty({ type: String, format: 'date-time', description: 'When this sign-in challenge expires' })
  expiresAt!: string;
}

/** Whether this account has 2FA, whether the server can offer it, and how many codes are left. */
export class TwoFactorStatusDto {
  @ApiProperty({ description: 'Whether two-factor authentication is on for this account' })
  enabled!: boolean;

  @ApiProperty({ description: 'Whether this server can offer two-factor authentication' })
  available!: boolean;

  @ApiProperty({ description: 'Whether the instance requires every account to use a second factor' })
  required!: boolean;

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

/**
 * The code that completes a pending enrollment.
 *
 * The field is `2fa` because the library's guard options read the presented code from `body['2fa']`, and
 * one name across the account routes means a client never has to remember which route wants which. It
 * carries no `@IsNotEmpty()`: a missing one must answer the same 403 `TwoFactorInvalidException` a wrong
 * one does, not a field validation 400 — `@IsOptional()` + `@IsString()` keep it on the whitelisted body
 * all the same.
 */
export class TwoFactorEnableRequestDto {
  @ApiProperty({
    description: 'The six-digit code the authenticator app shows for the pending secret',
    required: false,
    type: String,
  })
  @IsOptional()
  @IsString()
  '2fa'?: string;
}

/** The ten single-use recovery codes an enable (or a regeneration) issues, in the clear, exactly once. */
export class TwoFactorEnableDto {
  @ApiProperty({
    description: 'The new recovery codes, in the form XXXXX-XXXXX; they are stored hashed',
    type: [String],
  })
  recoveryCodes!: string[];
}

/**
 * The body of a recovery-code regeneration (US-004): the account password, and either factor code.
 *
 * `password` and `recoveryCode` are read by guards, which run before the validation pipe; the decorators
 * only keep them on the whitelisted body the handler receives and describe the contract. Neither is
 * `@IsNotEmpty()`: a missing password is `CurrentPasswordGuard`'s 403 and a missing code is
 * `TwoFactorForceGuard`'s 403/40005, and a field validation 400 would answer first.
 */
export class TwoFactorRecoveryCodesRequestDto {
  @ApiProperty({
    description: 'The account password that confirms the change',
    required: false,
    type: String,
  })
  @IsOptional()
  @IsString()
  password?: string;

  @ApiProperty({
    description: 'The six-digit code the authenticator app shows',
    required: false,
    type: String,
  })
  @IsOptional()
  @IsString()
  '2fa'?: string;

  @ApiProperty({
    description:
      'A recovery code the account printed earlier, instead of the authenticator code; a consumed one is spent and cannot be reused',
    required: false,
    type: String,
  })
  @IsOptional()
  @IsString()
  recoveryCode?: string;
}

/**
 * The answer an enrollment at sign-in gives (US-008): the session it just opened, and the recovery codes
 * the enrollment issued.
 *
 * It extends the sign-in answer rather than wrapping it, because the client treats the enrollment as a
 * completed sign-in: the tokens go straight into the session and the codes are shown once. The codes are
 * part of the contract on purpose — the web enrollment step renders them, and a generated client that
 * could not see them would have to guess at the field name.
 */
export class TwoFactorEnrollmentResponseDto extends AuthResponseDto {
  @ApiProperty({
    description: 'The new recovery codes, in the form XXXXX-XXXXX; they are stored hashed',
    type: [String],
  })
  declare recoveryCodes: string[];
}

/**
 * The body a sign-in completes with: the challenge token its password step answered, and either factor.
 *
 * The token is the request's only credential — the route is public and the code step has no session — so
 * `TwoFactorChallengeGuard` reads it before anything else runs. `2fa` and `recoveryCode` keep the names
 * and the optional-not-`@IsNotEmpty()` treatment the account routes use: a missing code must answer the
 * guard's 403/40005, not a field validation 400, and an unknown or spent token answers 401 from the
 * challenge guard either way.
 */
export class TwoFactorLoginRequestDto {
  @ApiProperty({
    description: 'The challenge token the password step answered for an account with two-factor on',
    required: false,
    type: String,
  })
  @IsOptional()
  @IsString()
  challengeToken?: string;

  @ApiProperty({
    description: 'The six-digit code the authenticator app shows',
    required: false,
    type: String,
  })
  @IsOptional()
  @IsString()
  '2fa'?: string;

  @ApiProperty({
    description: 'A recovery code the account printed earlier, instead of the authenticator code',
    required: false,
    type: String,
  })
  @IsOptional()
  @IsString()
  recoveryCode?: string;
}

/**
 * The body that starts an enrollment at sign-in (US-008): the enrollment challenge token, and nothing
 * else. The route is public and the token is its only credential, so `TwoFactorChallengeGuard` reads it
 * before the handler runs; the decorators keep it on the whitelisted body all the same.
 */
export class TwoFactorEnrollmentSetupRequestDto {
  @ApiProperty({
    description: 'The enrollment challenge token the password step answered',
    required: false,
    type: String,
  })
  @IsOptional()
  @IsString()
  challengeToken?: string;
}

/**
 * The body that completes an enrollment at sign-in (US-008): the same challenge token, and the code the
 * authenticator shows for the secret the setup step answered.
 *
 * `2fa` is the name the library's guard options read (`body['2fa']`), so one field name spans the account
 * routes and both sign-in steps. Like the sign-in code step it carries no `@IsNotEmpty()`: a missing code
 * must answer the 403 `TwoFactorInvalidException` a wrong one does, not a field validation 400.
 */
export class TwoFactorEnrollmentRequestDto {
  @ApiProperty({
    description: 'The enrollment challenge token the password step answered',
    required: false,
    type: String,
  })
  @IsOptional()
  @IsString()
  challengeToken?: string;

  @ApiProperty({
    description: 'The six-digit code the authenticator app shows for the secret the setup step answered',
    required: false,
    type: String,
  })
  @IsOptional()
  @IsString()
  '2fa'?: string;
}

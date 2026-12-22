import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsObject, IsString, MaxLength, Validate, ValidatorConstraint } from 'class-validator';
import type { ValidatorConstraintInterface } from 'class-validator';

/** No NUL and no lone surrogate: PostgreSQL TEXT cannot store either. */
@ValidatorConstraint({ name: 'storableText', async: false })
class StorableTextConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return typeof value === 'string' && !value.includes(String.fromCharCode(0)) && (value as string & { isWellFormed(): boolean }).isWellFormed();
  }
}

export const PASSKEY_NAME_MAX = 100;

/** Body of `POST /auth/passkeys`. The name is trimmed before it is checked. */
export class RegisterPasskeyDto {
  @ApiProperty({ description: 'The challenge id the options route answered' })
  @IsString({ message: 'common.validation.isString' })
  @IsNotEmpty({ message: 'common.validation.isNotEmpty' })
  declare challengeId: string;

  @ApiProperty({ description: 'The name shown in the list, 1 to 100 characters after trimming', maxLength: PASSKEY_NAME_MAX })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'common.validation.isString' })
  @IsNotEmpty({ message: 'common.validation.isNotEmpty' })
  @MaxLength(PASSKEY_NAME_MAX, { message: `common.validation.maxLength|{"max":${PASSKEY_NAME_MAX}}` })
  @Validate(StorableTextConstraint, { message: 'common.validation.storableText' })
  declare name: string;

  @ApiProperty({ type: Object, description: 'The browser\'s registration answer (PublicKeyCredential JSON)' })
  @IsObject({ message: 'common.validation.isObject' })
  declare credential: Record<string, unknown>;
}

export class PasskeyDto {
  @ApiProperty() declare id: string;
  @ApiProperty() declare name: string;
  @ApiProperty({ type: String, format: 'date-time' }) declare createdAt: Date;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) declare lastUsedAt: Date | null;
}

/** Body of `POST /auth/login/passkey`. */
export class PasskeySignInDto {
  @ApiProperty({ description: 'The challenge id the sign-in options route answered' })
  @IsString({ message: 'common.validation.isString' })
  @IsNotEmpty({ message: 'common.validation.isNotEmpty' })
  declare challengeId: string;

  @ApiProperty({ type: Object, description: 'The browser\'s sign-in answer (PublicKeyCredential JSON)' })
  @IsObject({ message: 'common.validation.isObject' })
  declare credential: Record<string, unknown>;
}

import { ApiProperty } from '@nestjs/swagger';
import { IsObject, IsOptional, IsString } from 'class-validator';

/**
 * The proof fields of a route marked `@RequiresIdentityProof()`. Combine them with the route's own body:
 * `class ChangeThingDto extends IntersectionType(UpdateThingDto, IdentityProofDto) {}`.
 *
 * All optional here: `IdentityProofGuard` answers a missing or wrong proof with its own 403. Never pass this
 * DTO on as a whole. An approval request stores its input, so hand it the route's own fields only.
 */
export class IdentityProofDto {
  @ApiProperty({ description: 'Proof by password', required: false, type: String })
  @IsOptional()
  @IsString()
  password?: string;

  @ApiProperty({ description: 'Proof by authenticator code', required: false, type: String })
  @IsOptional()
  @IsString()
  '2fa'?: string;

  @ApiProperty({ description: 'Proof by recovery code', required: false, type: String })
  @IsOptional()
  @IsString()
  recoveryCode?: string;

  @ApiProperty({
    description: 'Proof by passkey: `{ challengeId, credential }` for a challenge of `POST /auth/passkeys/step-up/options`',
    required: false,
    type: Object,
  })
  @IsOptional()
  @IsObject()
  passkey?: Record<string, unknown>;
}

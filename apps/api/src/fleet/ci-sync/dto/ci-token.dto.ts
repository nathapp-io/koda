import { ApiProperty, IntersectionType } from '@nestjs/swagger';
import { IsString, Matches, MaxLength } from 'class-validator';
import { IdentityProofDto } from '../../../auth/identity-proof/dto/identity-proof.dto';
import type { GitLabSyncTokenStatus } from '../gitlab-sync-token.service';

const CI_TOKEN_MAX_LENGTH = 512;

export class SaveCiTokenFieldsDto {
  @ApiProperty({
    description: 'A GitLab token that may write the CI variables of this project; written to the secret store and '
      + 'never returned',
  })
  @IsString({ message: 'common.validation.isString' })
  // One run of printable characters: it travels in a request header.
  @Matches(/^[\x21-\x7e]+$/, { message: 'common.validation.tokenFormat' })
  @MaxLength(CI_TOKEN_MAX_LENGTH, { message: 'common.validation.tokenFormat' })
  declare token: string;
}

export class SaveCiTokenDto extends IntersectionType(SaveCiTokenFieldsDto, IdentityProofDto) {}

export class DeleteCiTokenDto extends IdentityProofDto {}

/** What is known of a repo's GitLab sync token. The token itself is not a property here. */
export class CiTokenDto {
  @ApiProperty({ description: 'A token is saved for this repo' }) declare configured: boolean;
  @ApiProperty({ type: String, nullable: true, description: 'The GitLab account the token belongs to' })
  declare username: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'ISO 8601; null when GitLab names no expiry' })
  declare expiresAt: string | null;
  @ApiProperty({ description: 'GitLab has refused the token since it was saved' }) declare invalid: boolean;
  @ApiProperty({ type: String, nullable: true, description: 'ISO 8601' }) declare savedAt: string | null;

  static from(status: GitLabSyncTokenStatus | null): CiTokenDto {
    return Object.assign(new CiTokenDto(), {
      configured: status !== null,
      username: status?.username ?? null,
      expiresAt: status?.expiresAt?.toISOString() ?? null,
      invalid: status?.invalid ?? false,
      savedAt: status?.savedAt.toISOString() ?? null,
    });
  }
}

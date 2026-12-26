import { ApiProperty, ApiPropertyOptional, IntersectionType } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsNotEmpty, IsString, ValidateIf } from 'class-validator';
import { IdentityProofDto } from '../../../auth/identity-proof/dto/identity-proof.dto';
import type { FlowRepo } from '../../repos/fleet-repos.service';
import type { Secret } from '../../secrets/secret.domain';
import {
  ciTargetState,
  CI_TARGET_KINDS,
  CI_TARGET_STATES,
  isTemporary,
  type CiSyncFailure,
  type CiTarget,
  type CiTargetKind,
  type CiTargetState,
} from '../ci-target.domain';

/** Optional, but never null. */
const whenSent = ValidateIf((_dto, value) => value !== undefined);

/** Where a copy of the secret is to go. */
export class CreateCiTargetFieldsDto {
  @ApiProperty({ description: 'The fleet repo to copy the secret to; it must be inside the scope of the secret' })
  @IsString({ message: 'common.validation.isString' })
  @IsNotEmpty({ message: 'common.validation.isNotEmpty' })
  declare repoId: string;

  @ApiProperty({
    enum: CI_TARGET_KINDS,
    description: 'A GitHub repository secret, a GitHub environment secret or a GitLab project variable',
  })
  @IsIn(CI_TARGET_KINDS, { message: 'common.validation.isIn' })
  declare kind: CiTargetKind;

  @ApiPropertyOptional({
    description: 'The GitHub environment; required for GITHUB_ENVIRONMENT and refused for the other kinds',
  })
  @whenSent
  @IsString({ message: 'common.validation.isString' })
  declare environment?: string;

  @ApiPropertyOptional({ description: 'The name of the copy on the forge; the name of the secret when left out' })
  @whenSent
  @IsString({ message: 'common.validation.isString' })
  declare name?: string;

  @ApiPropertyOptional({
    default: false,
    description: 'GitLab only: give the variable to pipelines of protected branches and tags only',
  })
  @whenSent
  @IsBoolean({ message: 'common.validation.isBoolean' })
  declare 'protected'?: boolean;

  @ApiPropertyOptional({
    default: false,
    description: 'Overwrite a copy of this name that the forge already holds; otherwise the sync fails',
  })
  @whenSent
  @IsBoolean({ message: 'common.validation.isBoolean' })
  declare replaceExisting?: boolean;
}

export class CreateCiTargetDto extends IntersectionType(CreateCiTargetFieldsDto, IdentityProofDto) {}

export class DeleteCiTargetFieldsDto {
  @ApiPropertyOptional({
    default: false,
    description: 'Leave the copy on the forge and only forget it; otherwise it is removed from the forge',
  })
  @whenSent
  @IsBoolean({ message: 'common.validation.isBoolean' })
  declare keepForgeCopy?: boolean;
}

export class DeleteCiTargetDto extends IntersectionType(DeleteCiTargetFieldsDto, IdentityProofDto) {}

/** One target as metadata. No value, token or store detail is a property here. */
export class CiTargetDto {
  @ApiProperty() declare id: string;
  @ApiProperty() declare repoId: string;
  @ApiProperty({ description: 'owner/name' }) declare repo: string;
  @ApiProperty({ enum: CI_TARGET_KINDS }) declare kind: CiTargetKind;
  @ApiProperty({ description: 'GitHub environment; `*` for GitLab; empty for a repository secret' })
  declare environment: string;
  @ApiProperty() declare name: string;
  @ApiProperty({ description: 'GitLab only: the variable is for protected branches and tags' })
  declare 'protected': boolean;
  @ApiProperty({ description: 'The next first push may overwrite a copy that is already there' })
  declare replaceExisting: boolean;
  @ApiProperty({
    enum: CI_TARGET_STATES,
    description: 'removing: the copy is being taken off the forge. failed: see failure. off: the secret is disabled '
      + 'and there is no copy. synced: the forge holds the current value. pending: not written yet',
  })
  declare state: CiTargetState;
  @ApiProperty({ type: Number, nullable: true, description: 'The version of the secret last written to the forge' })
  declare version: number | null;
  @ApiProperty({ type: String, nullable: true, description: 'When that write was confirmed, ISO 8601' })
  declare syncedAt: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Why the last attempt failed, as a fixed word' })
  declare failure: CiSyncFailure | null;
  @ApiProperty({
    type: Boolean,
    nullable: true,
    description: 'The failure is retried by koda; false waits for a person. Null without a failure',
  })
  declare failureTemporary: boolean | null;
  @ApiProperty({ type: String, nullable: true, description: 'ISO 8601' }) declare failedAt: string | null;
  @ApiProperty({
    type: Boolean,
    nullable: true,
    description: 'GitHub only, for a synced copy: GitHub reports a later change than the one koda made, or no '
      + 'longer has the copy. Read at most once a minute; null when it was not read',
  })
  declare changedOutside: boolean | null;
  @ApiProperty({ description: 'ISO 8601' }) declare createdAt: string;

  static from(target: CiTarget, repo: FlowRepo, secret: Secret, changedOutside: boolean | null = null): CiTargetDto {
    const { id, repoId, kind, environment, name, replaceExisting, lastError } = target;
    return Object.assign(new CiTargetDto(), {
      id, repoId, repo: `${repo.owner}/${repo.name}`, kind, environment, name,
      protected: target.protected, replaceExisting,
      state: ciTargetState(target, secret),
      version: target.syncedVersion,
      syncedAt: target.syncedAt?.toISOString() ?? null,
      failure: lastError,
      failureTemporary: lastError === null ? null : isTemporary(lastError),
      failedAt: target.lastErrorAt?.toISOString() ?? null,
      changedOutside,
      createdAt: target.createdAt.toISOString(),
    });
  }
}

export class CiSyncQueuedDto {
  @ApiProperty({ description: 'How many targets of the secret were queued' }) declare queued: number;
}

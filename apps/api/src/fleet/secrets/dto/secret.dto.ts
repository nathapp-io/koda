import { ApiHideProperty, ApiProperty, ApiPropertyOptional, IntersectionType } from '@nestjs/swagger';
import { Equals, IsArray, IsBoolean, IsIn, IsNotEmpty, IsOptional, IsString, ValidateIf } from 'class-validator';
import { IdentityProofDto } from '../../../auth/identity-proof/dto/identity-proof.dto';
import { KodaPageQuery } from '../../../common/dto/koda-page.query';
import { SECRET_LEVELS, type SecretLevel } from '../../../config/secret-stores.config';
import { NO_CI_TARGETS, type CiTargetCounts } from '../../ci-sync/ci-target.domain';
import { MASK_HOSTS_MAX } from '../masked-variable';
import { SECRET_DELIVERIES, SECRET_SCOPES, type Secret, type SecretDelivery, type SecretScope } from '../secret.domain';

/**
 * The store reasons a create or an update answers 503. `@nestjs/swagger` joins this to the 503 text of
 * `@RequiresIdentityProof()`, so the generated spec names all three reasons.
 */
export const SECRET_STORE_503_DESCRIPTION =
  'The level is bound to no store (fleet.secrets.levelUnbound), or the store cannot take the value ' +
  '(fleet.secrets.storeUnavailable)';

const MASK_HOSTS_DESCRIPTION =
  `The hosts a masked value may be sent to, 1 to ${MASK_HOSTS_MAX}; only with the MASKED_VARIABLE delivery`;

/** The create body of the GLOBAL route. The scope is the route's, never the body's. */
export class CreateSecretFieldsDto {
  @ApiProperty({ description: 'Name, unique at its scope' })
  @IsString({ message: 'common.validation.isString' })
  @IsNotEmpty({ message: 'common.validation.isNotEmpty' })
  declare name: string;

  @ApiProperty({ enum: SECRET_LEVELS, description: 'Fixed for the life of the secret' })
  @IsIn(SECRET_LEVELS, { message: 'common.validation.isIn' })
  declare level: SecretLevel;

  @ApiProperty({ description: 'The value; written to the secret store and never returned' })
  @IsString({ message: 'common.validation.isString' })
  @IsNotEmpty({ message: 'common.validation.isNotEmpty' })
  declare value: string;

  @ApiPropertyOptional({ enum: SECRET_DELIVERIES, isArray: true })
  @IsOptional()
  @IsArray({ message: 'common.validation.isArray' })
  @IsIn(SECRET_DELIVERIES, { each: true, message: 'common.validation.isIn' })
  declare deliveries?: SecretDelivery[];

  @ApiPropertyOptional({ type: String, isArray: true, description: MASK_HOSTS_DESCRIPTION })
  @IsOptional()
  @IsArray({ message: 'common.validation.isArray' })
  @IsString({ each: true, message: 'common.validation.isString' })
  declare maskHosts?: string[];
}

/** The project route's create body: `repoId` makes the secret a REPO secret. */
export class CreateProjectSecretFieldsDto extends CreateSecretFieldsDto {
  @ApiPropertyOptional({ type: String, nullable: true, description: 'A fleet repo of this project' })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  declare repoId?: string | null;
}

/** Rotation and metadata patch. */
export class UpdateSecretFieldsDto {
  @ApiPropertyOptional({ description: 'Replacement value; written to the secret store and never returned' })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  @IsNotEmpty({ message: 'common.validation.isNotEmpty' })
  declare value?: string;

  @ApiPropertyOptional({ enum: SECRET_DELIVERIES, isArray: true })
  @IsOptional()
  @IsArray({ message: 'common.validation.isArray' })
  @IsIn(SECRET_DELIVERIES, { each: true, message: 'common.validation.isIn' })
  declare deliveries?: SecretDelivery[];

  @ApiPropertyOptional({ type: String, isArray: true, description: MASK_HOSTS_DESCRIPTION })
  @IsOptional()
  @IsArray({ message: 'common.validation.isArray' })
  @IsString({ each: true, message: 'common.validation.isString' })
  declare maskHosts?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean({ message: 'common.validation.isBoolean' })
  declare disabled?: boolean;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Project route only: null moves the secret to the project' })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  declare repoId?: string | null;

  // The level never changes. The validation pipe would drop an unknown property silently, so it is
  // declared here to be refused.
  @ApiHideProperty()
  @Equals(undefined, { message: 'common.validation.notAllowed' })
  declare level?: never;
}

/** The delete body's own field, beside the proof of identity. */
export class DeleteSecretFieldsDto {
  @ApiPropertyOptional({
    default: false,
    description: 'Leave the CI copies on the forges and only forget them; otherwise they are removed',
  })
  // Not `IsOptional`, which would let null through.
  @ValidateIf((_dto, value) => value !== undefined)
  @IsBoolean({ message: 'common.validation.isBoolean' })
  declare keepForgeCopies?: boolean;
}

export class DeleteSecretDto extends IntersectionType(DeleteSecretFieldsDto, IdentityProofDto) {}

export class CreateSecretDto extends IntersectionType(CreateSecretFieldsDto, IdentityProofDto) {}

export class CreateProjectSecretDto extends IntersectionType(CreateProjectSecretFieldsDto, IdentityProofDto) {}

export class UpdateSecretDto extends IntersectionType(UpdateSecretFieldsDto, IdentityProofDto) {}

/** The list query: the shared 1-based page. */
export class ListSecretsQuery extends KodaPageQuery {}

/** How many CI targets of a secret are in each state, as `GET targets` names them. */
export class CiTargetCountsDto implements CiTargetCounts {
  @ApiProperty() declare synced: number;
  @ApiProperty() declare pending: number;
  @ApiProperty() declare failed: number;
  @ApiProperty() declare off: number;
  @ApiProperty() declare removing: number;
}

/** One secret as metadata. Neither the value nor its store key is a property here. */
export class SecretDto {
  @ApiProperty() declare id: string;
  @ApiProperty({ enum: SECRET_SCOPES }) declare scope: SecretScope;
  @ApiProperty({ type: String, nullable: true }) declare projectId: string | null;
  @ApiProperty({ type: String, nullable: true }) declare repoId: string | null;
  @ApiProperty() declare name: string;
  @ApiProperty({ enum: SECRET_LEVELS }) declare level: SecretLevel;
  @ApiProperty({ enum: SECRET_DELIVERIES, isArray: true }) declare deliveries: SecretDelivery[];
  @ApiProperty({ type: String, isArray: true, description: 'Empty when the secret is not masked' })
  declare maskHosts: string[];
  @ApiProperty({ description: 'Counts the values the secret has had' }) declare version: number;
  @ApiProperty({ description: 'The store that holds the current value' }) declare storeId: string;
  @ApiProperty() declare disabled: boolean;
  @ApiProperty() declare createdById: string;
  @ApiProperty() declare updatedById: string;
  @ApiProperty({ description: 'ISO 8601' }) declare createdAt: string;
  @ApiProperty({ description: 'ISO 8601' }) declare updatedAt: string;
  @ApiProperty({
    type: CiTargetCountsDto,
    nullable: true,
    description: 'Null when a change was applied and the counts could not be read; a list read has them',
  })
  declare ciTargets: CiTargetCountsDto | null;

  static from(secret: Secret, ciTargets: CiTargetCounts | null = NO_CI_TARGETS): SecretDto {
    return Object.assign(new SecretDto(), {
      id: secret.id,
      scope: secret.scope,
      projectId: secret.projectId,
      repoId: secret.repoId,
      name: secret.name,
      level: secret.level,
      deliveries: [...secret.deliveries],
      maskHosts: [...secret.maskHosts],
      version: secret.version,
      storeId: secret.storeId,
      disabled: secret.disabledAt !== null,
      createdById: secret.createdById,
      updatedById: secret.updatedById,
      createdAt: secret.createdAt.toISOString(),
      updatedAt: secret.updatedAt.toISOString(),
      ciTargets: ciTargets && { ...ciTargets },
    });
  }
}

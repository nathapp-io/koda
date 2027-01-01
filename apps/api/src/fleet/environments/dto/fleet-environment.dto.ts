import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsString,
  MaxLength,
  MinLength,
  Validate,
  ValidateIf,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';
import {
  ENVIRONMENT_NAME_MAX,
  ENVIRONMENT_URL_MAX,
  isValidVersionField,
  VERSION_FIELD_DEFAULT,
  VERSION_FIELD_MAX,
  VERSION_FIELD_PATTERN,
  type FleetEnvironmentEntry,
} from '../domain/fleet-environment.domain';
import { StorableTextConstraint } from '../../../common/validation/storable-text.validator';

const DATE = { format: 'date-time' } as const;
const NULLABLE_DATE = { type: String, format: 'date-time', nullable: true } as const;

/**
 * The stored text rule of both bodies: a name or an address holding a NUL or a lone surrogate passes
 * the URL and the length rules and then cannot be written to PostgreSQL, and the approval request
 * opened for it could not be written either. The message is the i18n key the filter translates.
 */
const STORABLE_TEXT = { message: 'common.validation.storableText' } as const;

/** The trim both bodies apply before their length rule, so `  prod  ` counts as `prod`. */
const trim = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);

/**
 * The address of an environment, refused before the approval gate: an approval request stores the
 * body it was opened for and the list answers it, so the body pipe refuses everything that cannot
 * parse as an `http` or `https` address, and everything that carries a user name or a password. No
 * approval request therefore ever holds a credential (US-004).
 *
 * What the address resolves to is a different question: `OutboundUrlGuard.checkUrl` refuses a
 * private destination when the write runs, and that refusal is a 400 that names its reason.
 */
@ValidatorConstraint({ name: 'kodaEnvironmentUrl' })
export class EnvironmentUrlConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.hostname === '') return false;
    return parsed.username === '' && parsed.password === '';
  }

  defaultMessage(): string {
    return 'fleet.environment.url';
  }
}

/** One name of a field path, as the pipe checks it (the same rule `isValidVersionField` holds). */
@ValidatorConstraint({ name: 'kodaVersionField' })
export class VersionFieldConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return typeof value === 'string' && isValidVersionField(value);
  }

  defaultMessage(): string {
    return 'fleet.environment.versionField';
  }
}

/**
 * US-004: one environment as the admin routes answer it. `repo` is `<owner>/<name>`, `releaseTag`
 * the tag koda last saw for that repository (null before the first read) and `watching` the
 * repository's release-watch switch. The address is answered by the list, so a body the approval
 * gate stores must hold no secret — which is what `EnvironmentUrlConstraint` enforces.
 */
export class FleetEnvironmentDto {
  @ApiProperty() declare id: string;
  @ApiProperty() declare repoId: string;
  @ApiProperty({ description: '<owner>/<name> of the repository the environment belongs to' }) declare repo: string;
  @ApiProperty() declare name: string;
  @ApiProperty({ description: 'The address that answers the version; it holds no credential' }) declare url: string;
  @ApiProperty({ description: 'The field of the answer that carries the version', example: VERSION_FIELD_DEFAULT })
  declare versionField: string;
  @ApiPropertyOptional({ nullable: true, type: String, description: 'The last version koda read; null before' })
  declare version: string | null;
  @ApiProperty(NULLABLE_DATE) declare readAt: string | null;
  @ApiPropertyOptional({ nullable: true, type: String, description: 'The tag koda last saw for the repository' })
  declare releaseTag: string | null;
  @ApiProperty({ description: 'Whether the repository\'s release watch is switched on' }) declare watching: boolean;

  static from(entry: FleetEnvironmentEntry): FleetEnvironmentDto {
    return Object.assign(new FleetEnvironmentDto(), {
      id: entry.id,
      repoId: entry.repoId,
      repo: `${entry.repoOwner}/${entry.repoName}`,
      name: entry.name,
      url: entry.url,
      versionField: entry.versionField,
      version: entry.version,
      readAt: entry.readAt === null ? null : entry.readAt.toISOString(),
      releaseTag: entry.releaseTag,
      watching: entry.watching,
    });
  }
}

/** `GET /fleet/environments`: every environment of a live project, by repository and then by name. */
export class FleetEnvironmentListDto {
  @ApiProperty({ type: [FleetEnvironmentDto], description: 'Every environment, by repository and then by name' })
  declare environments: FleetEnvironmentDto[];
}

/** `POST /fleet/environments`: the new environment. */
export class CreateFleetEnvironmentDto {
  @ApiProperty({ description: 'The repository the environment belongs to' })
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  repoId!: string;

  @ApiProperty({ maxLength: ENVIRONMENT_NAME_MAX, description: 'Trimmed before its length is checked' })
  @Transform(trim)
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  @MaxLength(ENVIRONMENT_NAME_MAX, { message: 'common.validation.maxLength|{"max":80}' })
  @Validate(StorableTextConstraint, STORABLE_TEXT)
  name!: string;

  @ApiProperty({
    maxLength: ENVIRONMENT_URL_MAX,
    description: 'The http or https address that answers the version; it must hold no credential',
  })
  @Transform(trim)
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  @MaxLength(ENVIRONMENT_URL_MAX, { message: 'common.validation.maxLength|{"max":500}' })
  @Validate(StorableTextConstraint, STORABLE_TEXT)
  @Validate(EnvironmentUrlConstraint)
  url!: string;

  @ApiPropertyOptional({
    maxLength: VERSION_FIELD_MAX,
    pattern: VERSION_FIELD_PATTERN,
    description: 'The field that carries the version; `version` when absent',
  })
  @ValidateIf((_body, value) => value !== undefined)
  @IsString({ message: 'common.validation.isString' })
  @Validate(VersionFieldConstraint)
  versionField?: string;
}

/**
 * `PATCH /fleet/environments/:id`: any of the name, the address and the field. A field is optional
 * only when it is absent (`ValidateIf` on `undefined`, not `@IsOptional`): a body that sends `null`
 * for one is refused with 400 rather than reaching the write with a null.
 */
export class UpdateFleetEnvironmentDto {
  @ApiPropertyOptional({ maxLength: ENVIRONMENT_NAME_MAX, description: 'Trimmed before its length is checked' })
  @ValidateIf((_body, value) => value !== undefined)
  @Transform(trim)
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  @MaxLength(ENVIRONMENT_NAME_MAX, { message: 'common.validation.maxLength|{"max":80}' })
  @Validate(StorableTextConstraint, STORABLE_TEXT)
  name?: string;

  @ApiPropertyOptional({
    maxLength: ENVIRONMENT_URL_MAX,
    description: 'The http or https address that answers the version; it must hold no credential',
  })
  @ValidateIf((_body, value) => value !== undefined)
  @Transform(trim)
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  @MaxLength(ENVIRONMENT_URL_MAX, { message: 'common.validation.maxLength|{"max":500}' })
  @Validate(StorableTextConstraint, STORABLE_TEXT)
  @Validate(EnvironmentUrlConstraint)
  url?: string;

  @ApiPropertyOptional({
    maxLength: VERSION_FIELD_MAX,
    pattern: VERSION_FIELD_PATTERN,
    description: 'The field that carries the version',
  })
  @ValidateIf((_body, value) => value !== undefined)
  @IsString({ message: 'common.validation.isString' })
  @Validate(VersionFieldConstraint)
  versionField?: string;
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { expandStoredEntries } from '../entry-matcher';
import type { RoleDomain, RoleScope } from '../permissions.types';

/** `key` is the role's stable identifier: kebab-case, two to forty-nine characters. */
export const ROLE_KEY_PATTERN = /^[a-z][a-z0-9-]{1,48}$/;
export const ROLE_SCOPES: readonly RoleScope[] = ['GLOBAL', 'PROJECT'];

/**
 * One role as the roles API returns it. `key` and `scope` are fixed for the life of a role, `system`
 * marks a seeded role and `locked` marks the owner role, which no write may change.
 *
 * `permissions` is the stored entry list (wildcards, exclusions and `X.own` forms included);
 * `expandedKeys` is what those entries stand for, so a client can show the granted keys without
 * re-implementing the entry grammar.
 */
export class RoleDto {
  @ApiProperty() declare id: string;
  @ApiProperty({ description: 'Stable kebab-case identifier', example: 'project-admin' }) declare key: string;
  @ApiProperty() declare name: string;
  @ApiProperty({ description: 'Empty string when the role has no description' }) declare description: string;
  @ApiProperty({ enum: ROLE_SCOPES }) declare scope: RoleScope;
  @ApiProperty({ description: 'Seeded system role' }) declare system: boolean;
  @ApiProperty({ description: 'The owner role: no write may change or delete it' }) declare locked: boolean;
  @ApiProperty({ type: [String], description: 'Catalog entries, in the order they were stored' })
  declare permissions: string[];
  @ApiProperty({
    type: [String],
    description:
      'The keys the stored entries expand to, ascending; empty when the entries no longer expand',
  })
  declare expandedKeys: string[];

  static from(role: RoleDomain): RoleDto {
    return {
      id: role.id,
      key: role.key,
      name: role.name,
      description: role.description,
      scope: role.scope,
      system: role.system,
      locked: role.locked,
      permissions: role.permissions,
      expandedKeys: expandedKeysOf(role),
    };
  }
}

/**
 * `expandStoredEntries` as a sorted array. A role whose stored entries no longer expand grants nothing
 * (`PermissionService` logs and skips it), so it reports no expanded keys instead of failing the
 * whole roles listing; `permissions` still carries the raw list the editor has to fix.
 */
function expandedKeysOf(role: RoleDomain): string[] {
  try {
    return [...expandStoredEntries(role.permissions, role.scope).keys].sort();
  } catch {
    return [];
  }
}

export class CreateRoleDto {
  @ApiProperty({ example: 'qa', description: 'kebab-case; cannot change after creation' })
  @IsString({ message: 'common.validation.isString' })
  @Matches(ROLE_KEY_PATTERN, { message: 'common.validation.keyFormat' })
  declare key: string;

  @ApiProperty({ example: 'QA' })
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  @MaxLength(100, { message: 'common.validation.maxLength|{"max":100}' })
  declare name: string;

  @ApiPropertyOptional({ example: 'Runs the QA pass' })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  @MaxLength(500, { message: 'common.validation.maxLength|{"max":500}' })
  description?: string;

  @ApiProperty({ enum: ROLE_SCOPES, description: 'Cannot change after creation' })
  @IsIn(ROLE_SCOPES, { message: 'common.validation.isEnum' })
  declare scope: RoleScope;

  @ApiProperty({ type: [String], example: ['ticket.read', 'comment.create'] })
  @IsArray({ message: 'common.validation.isArray' })
  @IsString({ each: true, message: 'common.validation.isString' })
  declare permissions: string[];
}

/** `key` and `scope` are not accepted: they are fixed for the life of a role. */
export class UpdateRoleDto {
  @ApiPropertyOptional({ description: 'Rejected for a system role' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  @MaxLength(100, { message: 'common.validation.maxLength|{"max":100}' })
  name?: string;

  @ApiPropertyOptional()
  @ValidateIf((_object, value) => value !== undefined)
  @IsString({ message: 'common.validation.isString' })
  @MaxLength(500, { message: 'common.validation.maxLength|{"max":500}' })
  description?: string;

  @ApiPropertyOptional({ type: [String], description: 'Replaces the stored entry list' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsArray({ message: 'common.validation.isArray' })
  @IsString({ each: true, message: 'common.validation.isString' })
  permissions?: string[];
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
  Validate,
  ValidateIf,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';
import {
  PROJECT_MCP_TOKEN_SCHEMES,
  MCP_TOOL_PIN_RE,
  PROJECT_MCP_TRANSPORTS,
  PROJECT_MCP_AUTH_KINDS,
  PROJECT_MCP_OAUTH_GRANTS,
  type ProjectMcpAuthKind,
  type ProjectMcpOAuthGrant,
  type ProjectMcpServer,
  type ProjectMcpTokenScheme,
  type ProjectMcpTransport,
} from '../project-mcp.domain';

/**
 * thread-mcp US-003: the create body.
 *
 * `serverId` and `url` are the endpoint's identity; everything else is configuration a project admin
 * may set now or later. The `serverId` grammar is enforced by the service (`projects.mcpServerIdInvalid`
 * / `projects.mcpServerIdReserved`), because the route command re-validates the same body outside the
 * HTTP pipe and both must answer one 400 that names the field.
 *
 * The per-field rules the later validation story adds to `url`, `headers`, `tokenHeader`, `allowedTools`
 * and `instructions` are not here yet: this story owns the shape and the server id.
 */
export class CreateProjectMcpServerDto {
  @ApiProperty({ description: 'The project\'s name for the server: lowercase, dashes/underscores, no `__`, not `web` or `koda`' })
  @IsString({ message: 'common.validation.isString' })
  @IsNotEmpty({ message: 'common.validation.required' })
  declare serverId: string;

  @ApiProperty({ description: 'Absolute URL of the MCP endpoint (HTTP transport only)', maxLength: 2048 })
  @IsString({ message: 'common.validation.isString' })
  @MaxLength(2048, { message: 'projects.mcpUrlInvalid' })
  @IsNotEmpty({ message: 'common.validation.required' })
  declare url: string;

  @ApiPropertyOptional({ description: 'Extra request headers, never secret: a token belongs in the vault', type: Object })
  @IsOptional()
  @IsObject()
  declare headers?: Record<string, string>;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'The header the vault token is sent in; null sends no token' })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  declare tokenHeader?: string | null;

  @ApiPropertyOptional({ enum: PROJECT_MCP_AUTH_KINDS })
  @IsOptional()
  @IsIn(PROJECT_MCP_AUTH_KINDS, { message: 'common.validation.isIn' })
  declare authKind?: ProjectMcpAuthKind;

  @ApiPropertyOptional({ enum: PROJECT_MCP_OAUTH_GRANTS, nullable: true })
  @IsOptional()
  @IsIn(PROJECT_MCP_OAUTH_GRANTS, { message: 'common.validation.isIn' })
  declare oauthGrant?: ProjectMcpOAuthGrant | null;

  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsString()
  declare oauthClientId?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsString()
  declare oauthScope?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsString()
  declare oauthIssuer?: string | null;

  @ApiPropertyOptional({ enum: PROJECT_MCP_TOKEN_SCHEMES, description: 'How the token is written into that header' })
  @IsOptional()
  @IsIn(PROJECT_MCP_TOKEN_SCHEMES, { message: 'common.validation.isIn' })
  declare tokenScheme?: ProjectMcpTokenScheme;

  @ApiPropertyOptional({ enum: PROJECT_MCP_TRANSPORTS, description: 'How the endpoint is spoken to; absent means http' })
  @IsOptional()
  @IsIn(PROJECT_MCP_TRANSPORTS, { message: 'common.validation.isIn' })
  declare transport?: ProjectMcpTransport;

  @ApiPropertyOptional({ type: [String], nullable: true, description: 'Tool names the server may offer; null offers every tool' })
  @IsOptional()
  @IsArray({ message: 'common.validation.isArray' })
  @IsString({ each: true, message: 'common.validation.isString' })
  declare allowedTools?: string[] | null;

  @ApiPropertyOptional({ description: 'Connect timeout in milliseconds; its range is validated by the MCP server validation story' })
  @IsOptional()
  @IsInt()
  declare timeoutMs?: number;

  @ApiPropertyOptional({ description: 'Whether the server is offered to the project\'s native threads' })
  @IsOptional()
  @IsBoolean({ message: 'common.validation.isBoolean' })
  declare enabled?: boolean;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Notes a thread\'s agent reads about this server' })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  declare instructions?: string | null;
}

/**
 * Refuses any value it is asked about; the skip is the caller's `@ValidateIf`, not this constraint.
 *
 * `@IsEmpty()` was the earlier answer and was wrong in the other direction: it accepts `null` and `''`,
 * so `{ serverId: null, enabled: false }` passed validation and applied the rest of the patch instead of
 * answering 400 (fix round 2, F2). "The body names a serverId" is a presence rule, not a value rule.
 */
@ValidatorConstraint({ name: 'projectMcpServerIdImmutable', async: false })
class ProjectMcpServerIdImmutableConstraint implements ValidatorConstraintInterface {
  validate(): boolean {
    return false;
  }
}

/**
 * The `PATCH` body: the configuration fields, all optional.
 *
 * `serverId` is declared only to refuse it. The global pipe runs with `whitelist: true`, which *drops*
 * an undeclared property instead of rejecting it, so a body that renames a server would answer 200 and
 * change nothing. The property is kept and refused instead — for every value it can carry, `null` and
 * the empty string included — and the route command re-validates the same body through the same DTO.
 */
export class UpdateProjectMcpServerDto {
  @ApiPropertyOptional({ description: 'Refused: a server id is fixed when the server is created', deprecated: true })
  @ValidateIf((_object, value) => value !== undefined)
  @Validate(ProjectMcpServerIdImmutableConstraint, { message: 'projects.mcpServerIdImmutable' })
  declare serverId?: string;

  @ApiPropertyOptional({ description: 'Absolute URL of the MCP endpoint', maxLength: 2048 })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString({ message: 'common.validation.isString' })
  @MaxLength(2048, { message: 'projects.mcpUrlInvalid' })
  declare url?: string;

  @ApiPropertyOptional({ description: 'Extra request headers, never secret', type: Object })
  @ValidateIf((_object, value) => value !== undefined)
  @IsObject()
  declare headers?: Record<string, string>;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'The header the vault token is sent in; null sends no token' })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  declare tokenHeader?: string | null;

  @ApiPropertyOptional({ enum: PROJECT_MCP_AUTH_KINDS })
  @IsOptional()
  @IsIn(PROJECT_MCP_AUTH_KINDS, { message: 'common.validation.isIn' })
  declare authKind?: ProjectMcpAuthKind;

  @ApiPropertyOptional({ enum: PROJECT_MCP_OAUTH_GRANTS, nullable: true })
  @IsOptional()
  @IsIn(PROJECT_MCP_OAUTH_GRANTS, { message: 'common.validation.isIn' })
  declare oauthGrant?: ProjectMcpOAuthGrant | null;

  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsString()
  declare oauthClientId?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsString()
  declare oauthScope?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) @IsOptional() @IsString()
  declare oauthIssuer?: string | null;

  @ApiPropertyOptional({ enum: PROJECT_MCP_TOKEN_SCHEMES })
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(PROJECT_MCP_TOKEN_SCHEMES, { message: 'common.validation.isIn' })
  declare tokenScheme?: ProjectMcpTokenScheme;

  @ApiPropertyOptional({ enum: PROJECT_MCP_TRANSPORTS, description: 'How the endpoint is spoken to; a change is an endpoint change' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(PROJECT_MCP_TRANSPORTS, { message: 'common.validation.isIn' })
  declare transport?: ProjectMcpTransport;

  @ApiPropertyOptional({ type: [String], nullable: true, description: 'Tool names the server may offer; null offers every tool' })
  @IsOptional()
  @IsArray({ message: 'common.validation.isArray' })
  @IsString({ each: true, message: 'common.validation.isString' })
  declare allowedTools?: string[] | null;

  @ApiPropertyOptional({ description: 'Connect timeout in milliseconds; its range is validated by the MCP server validation story' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsInt()
  declare timeoutMs?: number;

  @ApiPropertyOptional({ description: 'Whether the server is offered to the project\'s native threads' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsBoolean({ message: 'common.validation.isBoolean' })
  declare enabled?: boolean;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Notes a thread\'s agent reads about this server' })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  declare instructions?: string | null;
}

/** One tool hash a project administrator explicitly approves. */
export class ApproveProjectMcpToolDto {
  @ApiProperty({ description: 'Discovered MCP tool name' })
  @IsString({ message: 'common.validation.isString' })
  @IsNotEmpty({ message: 'common.validation.required' })
  declare name: string;

  @ApiProperty({ description: 'Tool pin: 64 lowercase hexadecimal characters, or 16 for an approval made before nax 0.96.16', pattern: MCP_TOOL_PIN_RE.source })
  @IsString({ message: 'common.validation.isString' })
  @Matches(MCP_TOOL_PIN_RE, { message: 'projects.mcpApprovalInvalid' })
  declare schemaHash: string;
}

/** The replace-all approval request. */
export class ApproveProjectMcpToolsDto {
  @ApiProperty({ type: [ApproveProjectMcpToolDto], maxItems: 200 })
  @IsArray({ message: 'common.validation.isArray' })
  @ArrayMaxSize(200, { message: 'projects.mcpApprovalInvalid' })
  @ValidateNested({ each: true })
  @Type(() => ApproveProjectMcpToolDto)
  declare tools: ApproveProjectMcpToolDto[];

  @ApiProperty({ type: [String], description: 'Approved tool names that read-mode threads may use' })
  @IsArray({ message: 'common.validation.isArray' })
  @IsString({ each: true, message: 'common.validation.isString' })
  declare readOnly: string[];
}

/** Non-secret sign-in status for one OAuth project MCP server. */
export class ProjectMcpOAuthStatusDto {
  @ApiProperty({ enum: ['connected', 'sign_in_required', 'not_connected'] }) declare state: 'connected' | 'sign_in_required' | 'not_connected';
  @ApiProperty({ type: String, nullable: true }) declare connectedByName: string | null;
  @ApiProperty({ type: String, nullable: true }) declare connectedAt: string | null;
  @ApiProperty({ type: String, nullable: true }) declare lastError: string | null;
}

/** One project MCP server (spec §"API: project MCP servers"). */
export class ProjectMcpServerDto {
  @ApiProperty({ description: 'The project\'s name for the server; the route key' }) declare serverId: string;
  @ApiProperty({ description: 'Absolute URL of the MCP endpoint' }) declare url: string;
  @ApiProperty({ description: 'Extra request headers; never carries a token', type: Object })
  declare headers: Record<string, string>;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'The header the vault token is sent in' })
  declare tokenHeader: string | null;
  @ApiProperty({ enum: PROJECT_MCP_AUTH_KINDS }) declare authKind: ProjectMcpAuthKind;
  @ApiPropertyOptional({ enum: PROJECT_MCP_OAUTH_GRANTS, nullable: true }) declare oauthGrant: ProjectMcpOAuthGrant | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare oauthClientId: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare oauthScope: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare oauthIssuer: string | null;
  @ApiProperty({ type: ProjectMcpOAuthStatusDto, nullable: true }) declare oauthStatus: ProjectMcpOAuthStatusDto | null;
  @ApiProperty({ enum: PROJECT_MCP_TOKEN_SCHEMES }) declare tokenScheme: ProjectMcpTokenScheme;
  @ApiProperty({ enum: PROJECT_MCP_TRANSPORTS, description: 'How the endpoint is spoken to' })
  declare transport: ProjectMcpTransport;
  @ApiPropertyOptional({ type: [String], nullable: true, description: 'null offers every tool the server lists' })
  declare allowedTools: string[] | null;
  @ApiProperty() declare timeoutMs: number;
  @ApiProperty() declare enabled: boolean;
  @ApiPropertyOptional({ type: String, nullable: true }) declare instructions: string | null;
  @ApiProperty({ description: 'Tool name → the schema hash a human approved', type: Object })
  declare approvedTools: Record<string, string>;
  @ApiProperty({ type: [String], description: 'Approved names a read-only thread may use' })
  declare readOnlyTools: string[];
  @ApiProperty({ description: 'Withheld discoveries the ingest recorded: `{ name, reason, schemaHash, description, at }[]`' })
  declare pendingTools: ProjectMcpServer['pendingTools'];
  @ApiPropertyOptional({ type: String, nullable: true, description: 'ISO 8601: when the endpoint last changed; null when never' })
  declare endpointChangedAt: string | null;
  @ApiProperty({ description: 'ISO 8601' }) declare updatedAt: string;

  static from(server: ProjectMcpServer): ProjectMcpServerDto {
    return Object.assign(new ProjectMcpServerDto(), {
      serverId: server.serverId,
      url: server.url,
      headers: server.headers,
      tokenHeader: server.tokenHeader,
      authKind: server.authKind,
      oauthGrant: server.oauthGrant,
      oauthClientId: server.oauthClientId,
      oauthScope: server.oauthScope,
      oauthIssuer: server.oauthIssuer,
      oauthStatus: server.authKind === 'static' ? null : { state: 'not_connected', connectedByName: null, connectedAt: null, lastError: null },
      tokenScheme: server.tokenScheme,
      transport: server.transport,
      allowedTools: server.allowedTools,
      timeoutMs: server.timeoutMs,
      enabled: server.enabled,
      instructions: server.instructions,
      approvedTools: server.approvedTools,
      readOnlyTools: server.readOnlyTools,
      pendingTools: server.pendingTools,
      endpointChangedAt: server.endpointChangedAt?.toISOString() ?? null,
      updatedAt: server.updatedAt.toISOString(),
    });
  }
}

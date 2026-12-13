import { IsString, MinLength, Matches, IsOptional, IsUrl, IsBoolean, IsIn, MaxLength, ValidateIf, IsArray, ArrayMaxSize, ArrayUnique } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class UpdateProjectDto {
  @ApiProperty({
    description: 'Project name',
    example: 'Updated Project Name',
    required: false,
  })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  @MinLength(2, { message: 'common.validation.minLength|{"min":2}' })
  name?: string;

  @ApiProperty({
    description: 'Project slug - lowercase alphanumeric with hyphens',
    example: 'updated-project',
    required: false,
    pattern: '^[a-z0-9]+(-[a-z0-9]+)*$',
  })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  @Matches(/^[a-z0-9]+(-[a-z0-9]+)*$/, {
    message: 'projects.slugInvalid',
  })
  slug?: string;

  @ApiProperty({
    description: 'Project key - 2-6 uppercase letters',
    example: 'UPDATED',
    required: false,
    pattern: '^[A-Z]{2,6}$',
  })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  @Matches(/^[A-Z]{2,6}$/, {
    message: 'projects.keyInvalid',
  })
  key?: string;

  @ApiProperty({
    description: 'Project description',
    example: 'Updated description',
    required: false,
  })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  description?: string;

  @ApiPropertyOptional({
    description: 'Curated short project brief rendered into thread instructions (at most 3000 characters)',
    example: 'Koda is a fleet platform that tracks tickets for humans and agents.',
    nullable: true,
    required: false,
  })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  @MaxLength(3000, { message: 'common.validation.maxLength|{"max":3000}' })
  brief?: string | null;

  @ApiProperty({
    description: 'Git remote repository URL',
    example: 'https://github.com/nathapp-io/updated-repo',
    required: false,
  })
  @IsOptional()
  @IsUrl({}, { message: 'common.validation.isUrl' })
  gitRemoteUrl?: string;

  @ApiProperty({
    description: 'Automatically index commits on ticket close',
    example: false,
    required: false,
  })
  @IsOptional()
  @IsBoolean({ message: 'common.validation.isBoolean' })
  autoIndexOnClose?: boolean;

  @ApiProperty({
    description: 'Auto-assign mode for tickets: OFF, SUGGEST, or AUTO',
    example: 'SUGGEST',
    required: false,
    enum: ['OFF', 'SUGGEST', 'AUTO'],
  })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  @IsIn(['OFF', 'SUGGEST', 'AUTO'], { message: 'common.validation.isIn' })
  autoAssign?: string;

  @ApiPropertyOptional({
    description: 'CI webhook token for authentication',
    example: 'ci_webhook_token_123',
    required: false,
  })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  @MinLength(32, { message: 'common.validation.webhookSecretMinLength' })
  ciWebhookToken?: string;

  @ApiPropertyOptional({
    description: 'Enable graphify feature for this project',
    example: false,
    required: false,
  })
  @IsOptional()
  @IsBoolean({ message: 'common.validation.isBoolean' })
  graphifyEnabled?: boolean;

  // thread-web-tools US-002: the project's web tools settings. `@IsOptional()` lets an explicit null
  // through for the two nullable fields (null clears the column); a present value is validated.
  @ApiPropertyOptional({
    description: 'Enable web tools for this project’s native threads',
    example: true,
    required: false,
  })
  // Omission leaves the setting unchanged; explicit null is not a boolean.
  @ValidateIf((_object, value) => value !== undefined)
  @IsBoolean({ message: 'common.validation.isBoolean' })
  webEnabled?: boolean;

  @ApiPropertyOptional({
    description: 'Search backend for web tools: tavily, brave, exa or searxng; null clears it',
    example: 'searxng',
    enum: ['tavily', 'brave', 'exa', 'searxng'],
    nullable: true,
    required: false,
  })
  @IsOptional()
  @IsIn(['tavily', 'brave', 'exa', 'searxng'], { message: 'common.validation.isIn' })
  webSearchBackend?: 'tavily' | 'brave' | 'exa' | 'searxng' | null;

  @ApiPropertyOptional({
    description: 'Base URL of the project’s searxng instance (http or https, at most 2048 characters); null clears it',
    example: 'http://searx.lan:8080',
    nullable: true,
    required: false,
  })
  @IsOptional()
  @MaxLength(2048, { message: 'common.validation.maxLength|{"max":2048}' })
  // A private host has no TLD (`http://searx.lan:8080`), so `require_tld` stays off. The protocol is
  // required: a schemeless host would be stored here and then refused by the runner's `cleanThreadWeb`,
  // which needs an absolute http(s) URL — every native thread placed with it would fail to open (B2).
  @IsUrl(
    { protocols: ['http', 'https'], require_protocol: true, require_tld: false },
    { message: 'common.validation.isUrl' },
  )
  webSearchBaseUrl?: string | null;

  /**
   * pr-commands US-011 (PUBLISH-ENH-1): whether a thread-published PR body links back to the koda thread. Omission
   * leaves the setting unchanged; an explicit `null` is not a boolean and is refused.
   */
  @ApiPropertyOptional({
    description: 'Thread-published PR bodies link back to the koda thread (default on)',
    example: false,
    required: false,
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsBoolean({ message: 'common.validation.isBoolean' })
  threadPrKodaLink?: boolean;

  @ApiPropertyOptional({
    description: 'Ordered recommended machine-profile names (up to 8)',
    example: ['native', 'codex-high'],
    type: [String],
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsArray({ message: 'common.validation.isArray' })
  @ArrayMaxSize(8, { message: 'projects.recommendedProfilesLimit' })
  @ArrayUnique({ message: 'projects.recommendedProfilesUnique' })
  @IsString({ each: true, message: 'common.validation.isString' })
  @Matches(/^(?!koda-job-)[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, {
    each: true,
    message: 'projects.recommendedProfileInvalid',
  })
  recommendedProfiles?: string[];
}

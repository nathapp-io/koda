import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * US-002: the registered row a listed repo matches. It is what the add-repo dialog needs to show the
 * repo as taken — and, when the owning project is soft-deleted, why it is taken although nothing
 * dispatches into it.
 */
export class RegisteredRepoDto {
  @ApiProperty({ description: 'The registered FleetRepo id' })
  declare repoId: string;
  @ApiProperty({ description: 'The slug of the project that owns the registered row' })
  declare projectSlug: string;
  @ApiProperty({ description: 'The name of the project that owns the registered row' })
  declare projectName: string;
  @ApiProperty({ description: 'Whether the owning project is soft-deleted (the row still holds the identity)' })
  declare projectDeleted: boolean;
}

/** One repo an installation grants the App, with the registered row its identity matches. */
export class AvailableRepoDto {
  @ApiProperty({ description: 'The repository owner (the account login or an organization)' })
  declare owner: string;
  @ApiProperty({ description: 'The repository name' })
  declare name: string;
  @ApiProperty({ description: 'Whether the repository is private' })
  declare private: boolean;
  @ApiProperty({ description: 'The repository default branch' })
  declare defaultBranch: string;
  @ApiPropertyOptional({
    type: () => RegisteredRepoDto,
    nullable: true,
    description: 'The registered row this repo matches; null while the identity is free',
  })
  declare registered: RegisteredRepoDto | null;
}

/** One installation: the account that installed the App and the repos it grants it. */
export class AvailableInstallationDto {
  @ApiProperty({ description: 'The GitHub App installation id (BigInt as a decimal string)' })
  declare installationId: string;
  @ApiProperty({ description: 'The installation account login' })
  declare account: string;
  @ApiProperty({ enum: ['User', 'Organization'], description: 'Whether the installation belongs to a user or an organization' })
  declare accountType: 'User' | 'Organization';
  @ApiProperty({ type: String, nullable: true, description: 'Installation listing error, or null when successful' })
  declare error: string | null;
  @ApiProperty({ type: () => AvailableRepoDto, isArray: true, description: 'The repos this installation grants, by name' })
  declare repos: AvailableRepoDto[];
}

/**
 * US-002: every repo the instance's GitHub App can reach, across every installation, with each one
 * marked registered when a row already holds its identity.
 *
 * A short cache (see `AVAILABLE_REPOS_CACHE_TTL_MS`) answers the whole forge listing, so `fetchedAt`
 * names when the listing was actually read: two answers within the TTL carry the same instant.
 */
export class AvailableReposDto {
  @ApiProperty({ enum: ['github'], description: 'The forge this listing came from' })
  declare provider: 'github';
  @ApiProperty({ type: String, nullable: true, description: 'Where the App is installed for an account that is not covered yet; null when no App slug is configured' })
  declare installUrl: string | null;
  @ApiProperty({ description: 'Whether a forge page bound stopped the listing before it was complete' })
  declare truncated: boolean;
  @ApiProperty({ description: 'When the forge listing was read (ISO 8601)' })
  declare fetchedAt: string;
  @ApiProperty({ type: () => AvailableInstallationDto, isArray: true, description: 'The installations, by account' })
  declare accounts: AvailableInstallationDto[];
}

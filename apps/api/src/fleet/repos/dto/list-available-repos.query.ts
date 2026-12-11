import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';

/**
 * US-002: the one provider the available-repos listing answers. GitLab has no listing in this
 * feature — it keeps the typed host, owner, name and token form — so `gitlab` is a 400, not an empty
 * list.
 */
export const AVAILABLE_REPOS_PROVIDERS = ['github'] as const;

/** The two values `refresh` takes; anything else is a 400 rather than a silently ignored flag. */
export const AVAILABLE_REPOS_REFRESH_VALUES = ['true', 'false'] as const;

/**
 * US-002: the query of `GET /fleet/repos/available`. Query values arrive as strings, so `refresh` is
 * validated as the string it is and read as the flag the service takes.
 */
export class ListAvailableReposQuery {
  @ApiProperty({ enum: AVAILABLE_REPOS_PROVIDERS, description: 'The forge to list; only github is supported' })
  @IsIn(AVAILABLE_REPOS_PROVIDERS, { message: 'common.validation.isEnum' })
  declare provider: 'github';

  @ApiPropertyOptional({
    enum: AVAILABLE_REPOS_REFRESH_VALUES,
    description: 'Ignore the cached listing and read the forge again (the answer still replaces the cache)',
  })
  @IsOptional()
  @IsIn(AVAILABLE_REPOS_REFRESH_VALUES, { message: 'common.validation.isEnum' })
  declare refresh?: 'true' | 'false';
}

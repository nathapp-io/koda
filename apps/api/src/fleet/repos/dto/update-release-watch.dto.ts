import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, Max, Min, ValidateIf } from 'class-validator';
import { RELEASE_WATCH_DAYS_MAX, RELEASE_WATCH_DAYS_MIN } from '../domain/release-watch';

/**
 * `@IsOptional()` would also skip validation for an explicit `null`, which the service would then
 * read as a number it has to store in an `Int` column. Skipping only `undefined` keeps "omitted"
 * meaning "the stored number stays" while an explicit `null` fails validation with a 400.
 */
const isPresent = (_object: unknown, value: unknown): boolean => value !== undefined;

/**
 * The body of `PATCH /fleet/repos/:id/release-watch` (operator release watch US-003). `enabled` is
 * required, so a body that omits it (or sends a non-boolean) is a 400 and never reaches the service.
 * `days` is the number of days work waits for a release: a whole number from 1 to 90. Omitted keeps
 * the stored number; with `enabled: false` it is checked and otherwise ignored, because a repository
 * that is switched off keeps the number a later switch-on will wait with.
 */
export class UpdateReleaseWatchDto {
  @ApiProperty({ description: 'Report the unreleased work of this repository and its environments behind the latest release' })
  @IsBoolean() declare enabled: boolean;

  @ApiPropertyOptional({
    type: Number, minimum: RELEASE_WATCH_DAYS_MIN, maximum: RELEASE_WATCH_DAYS_MAX,
    description: 'How many days work waits for a release before it is reported; omitted keeps the stored number',
  })
  @ValidateIf(isPresent)
  @IsInt({ message: 'fleet.releaseWatch.days' })
  @Min(RELEASE_WATCH_DAYS_MIN, { message: 'fleet.releaseWatch.days' })
  @Max(RELEASE_WATCH_DAYS_MAX, { message: 'fleet.releaseWatch.days' })
  days?: number;
}

import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, ValidateIf } from 'class-validator';

export class PublishThreadDto {
  /**
   * thread-publish-pr US-003: an optional boolean, default false. Omission is legal, an explicit `null` is not:
   * `@IsOptional()` would skip it too and the publish would silently become a local-only one, so the skip is
   * narrowed to `undefined` and any other value reaches `@IsBoolean` (a 400).
   */
  @ApiPropertyOptional({ type: Boolean, description: 'Open a draft pull request for the published changes' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsBoolean()
  openPr?: boolean;
}

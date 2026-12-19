import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, ValidateIf } from 'class-validator';

/**
 * worktree-cleanup US-005: the archive route's optional body. A thread whose worktree still holds unpublished work
 * refuses a plain archive (409 `threads.archiveUnpublished`); `force: true` is the caller's explicit
 * acknowledgement of that warning. The archive has no other input, and a bodyless call stays legal.
 */
export class ArchiveThreadDto {
  /**
   * An optional boolean, default false. Omission is legal, an explicit `null` is not: `@IsOptional()` would skip it
   * too, so the skip is narrowed to `undefined` and any other value reaches `@IsBoolean` (a 400).
   */
  @ApiPropertyOptional({ type: Boolean, description: 'Archive even when a worktree holds unpublished work' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsBoolean({ message: 'common.validation.isBoolean' })
  force?: boolean;
}

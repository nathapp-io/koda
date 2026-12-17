import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, MaxLength, ValidateIf, MinLength } from 'class-validator';

export class DiscardThreadDto {
  @ApiPropertyOptional({ description: 'Repository of the thread worktree', minLength: 1, maxLength: 64 })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  @MaxLength(64, { message: 'common.validation.maxLength|{"max":64}' })
  repoId?: string;
}

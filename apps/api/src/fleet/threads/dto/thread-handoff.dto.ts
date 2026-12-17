import { ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateIf, MinLength } from 'class-validator';
import type { BashMode } from '../../common/protocol';

export class PlanThreadDto {
  @ApiPropertyOptional({ description: 'Repository of the thread worktree', minLength: 1, maxLength: 64 })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  @MaxLength(64, { message: 'common.validation.maxLength|{"max":64}' })
  repoId?: string;

  @ApiPropertyOptional({ type: [String], maxItems: 8 })
  @IsOptional() @IsArray() @ArrayMaxSize(8) @IsString({ each: true }) @MaxLength(64, { each: true })
  profiles?: string[];

  @ApiPropertyOptional({ minimum: 0.0001, maximum: 10_000, description: 'USD, > 0, at most 4 decimals' })
  @IsOptional() @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false }) @Min(0.0001) @Max(10_000)
  maxCostUsd?: number;
}

export class RunThreadDto {
  @ApiPropertyOptional({ description: 'Repository of the thread worktree', minLength: 1, maxLength: 64 })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  @MaxLength(64, { message: 'common.validation.maxLength|{"max":64}' })
  repoId?: string;

  @ApiPropertyOptional({ type: [String], maxItems: 8 })
  @IsOptional() @IsArray() @ArrayMaxSize(8) @IsString({ each: true }) @MaxLength(64, { each: true })
  profiles?: string[];

  @ApiPropertyOptional({ minimum: 0.0001, maximum: 10_000, description: 'USD, > 0, at most 4 decimals' })
  @IsOptional() @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false }) @Min(0.0001) @Max(10_000)
  maxCostUsd?: number;

  @ApiPropertyOptional({ enum: ['raw', 'gated', 'escalate'], default: 'raw', description: 'gated/escalate relay bash asks to the approvals inbox. Needs a runner with the approval relay.' })
  @IsOptional() @IsIn(['raw', 'gated', 'escalate']) bashMode?: BashMode;

  @ApiPropertyOptional()
  @IsOptional() @IsBoolean()
  acknowledgeOpenPr?: boolean;
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsString, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { REVIEW_INTERVAL_MAX_MINUTES, REVIEW_INTERVAL_MIN_MINUTES, REVIEW_TRIGGERS } from '../domain/fleet-review-setting.domain';

/**
 * `@IsOptional()` would also skip validation when the field is explicitly `null`, and the service then
 * spreads `null` as profiles (TypeError) or stores the string `'null'` in the Decimal column. Skipping
 * only `undefined` keeps "omitted" meaning "keep the stored value" while an explicit `null` fails
 * validation with a 400.
 */
const isPresent = (_object: unknown, value: unknown): boolean => value !== undefined;

/**
 * The timing fields are the one place where `null` is a value: an explicit `null` means "follow the
 * instance default", so the union and the range are checked for a value that is actually given.
 */
const isGiven = (_object: unknown, value: unknown): boolean => value !== undefined && value !== null;

export class UpdateAutoReviewDto {
  @ApiProperty() @IsBoolean() declare enabled: boolean;
  @ApiPropertyOptional({ type: [String], maxItems: 8 })
  @ValidateIf(isPresent) @IsArray() @ArrayMaxSize(8) @IsString({ each: true }) @MaxLength(64, { each: true }) profiles?: string[];
  @ApiPropertyOptional({ minimum: 0.0001, maximum: 10000, description: 'USD, at most 4 decimals' })
  @ValidateIf(isPresent) @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false }) @Min(0.0001) @Max(10_000) maxCostUsd?: number;
  /**
   * US-002: this repo's own trigger. Omitted keeps the stored one, `null` follows the instance
   * default, and `instant` clears the stored minutes (the invariant the service enforces).
   */
  @ApiPropertyOptional({ enum: REVIEW_TRIGGERS, nullable: true, description: 'This repo\'s review trigger; null follows the instance default' })
  @ValidateIf(isGiven) @IsIn(REVIEW_TRIGGERS, { message: 'fleet.reviewSettings.trigger' })
  trigger?: 'interval' | 'instant' | null;
  /** US-002: this repo's backup interval. Only allowed while the resulting trigger is `interval`. */
  @ApiPropertyOptional({
    type: Number, minimum: REVIEW_INTERVAL_MIN_MINUTES, maximum: REVIEW_INTERVAL_MAX_MINUTES, nullable: true,
    description: 'Minutes between backup passes; null follows the instance default',
  })
  @ValidateIf(isGiven) @IsInt({ message: 'fleet.reviewSettings.intervalMinutes' })
  @Min(REVIEW_INTERVAL_MIN_MINUTES, { message: 'fleet.reviewSettings.intervalMinutes' })
  @Max(REVIEW_INTERVAL_MAX_MINUTES, { message: 'fleet.reviewSettings.intervalMinutes' })
  intervalMinutes?: number | null;
}

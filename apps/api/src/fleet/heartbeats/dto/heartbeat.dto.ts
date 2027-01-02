import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsInt, IsString, Max, MaxLength, Min, MinLength, Validate, ValidateIf } from 'class-validator';
import { StorableTextConstraint } from '../../../common/validation/storable-text.validator';
import {
  heartbeatStatus,
  type HeartbeatRecord,
  type HeartbeatState,
} from '../domain/heartbeat.domain';

/** Every state `heartbeatStatus` answers, in the order it decides them. */
export const HEARTBEAT_STATES = ['waiting', 'ok', 'failed', 'late'] as const satisfies readonly HeartbeatState[];

/** `name` is 1 to 80 characters after trimming. */
export const HEARTBEAT_NAME_MAX = 80;
/** `intervalSec`: 300 seconds to 366 days. */
export const HEARTBEAT_INTERVAL = { min: 300, max: 31_622_400 } as const;
/** `graceSec`: 60 seconds to 7 days. */
export const HEARTBEAT_GRACE = { min: 60, max: 604_800 } as const;

const DATE = { format: 'date-time' } as const;
const NULLABLE_DATE = { type: String, format: 'date-time', nullable: true } as const;

/** The trim both bodies apply before their length rule, so `  name  ` counts as `name`. */
const trimName = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);

/**
 * US-003: one heartbeat as the admin routes answer it. It never carries the token or its hash —
 * `HeartbeatRecord.tokenHash` is left out on purpose, and only `HeartbeatCreatedDto` names a token.
 */
export class HeartbeatDto {
  @ApiProperty() declare id: string;
  @ApiProperty() declare name: string;
  @ApiProperty({ description: 'How often the script pings, in seconds' }) declare intervalSec: number;
  @ApiProperty({ description: 'How long after the due time the ping may still arrive, in seconds' }) declare graceSec: number;
  @ApiProperty({ enum: HEARTBEAT_STATES, description: 'What the last ping says' }) declare state: HeartbeatState;
  @ApiProperty({ ...DATE, description: 'When the next ping is due, plus the grace period' }) declare dueAt: string;
  @ApiProperty(NULLABLE_DATE) declare lastPingAt: string | null;
  @ApiPropertyOptional({ nullable: true, type: Boolean }) declare lastPingOk: boolean | null;
  @ApiProperty(DATE) declare createdAt: string;

  static from(record: HeartbeatRecord, now: Date): HeartbeatDto {
    const status = heartbeatStatus(record, now);
    return Object.assign(new HeartbeatDto(), {
      id: record.id,
      name: record.name,
      intervalSec: record.intervalSec,
      graceSec: record.graceSec,
      state: status.state,
      dueAt: status.dueAt.toISOString(),
      lastPingAt: record.lastPingAt === null ? null : record.lastPingAt.toISOString(),
      lastPingOk: record.lastPingOk,
      createdAt: record.createdAt.toISOString(),
    });
  }
}

/** `GET /fleet/heartbeats`: every heartbeat, by name. */
export class HeartbeatListDto {
  @ApiProperty({ ...DATE, description: "The server's time of the answer" }) declare generatedAt: string;
  @ApiProperty({ type: [HeartbeatDto], description: 'Every heartbeat, by name' }) declare heartbeats: HeartbeatDto[];
}

/** The answer of the two routes that make a token: the heartbeat, and the token shown once. */
export class HeartbeatCreatedDto {
  @ApiProperty({ type: HeartbeatDto }) declare heartbeat: HeartbeatDto;
  @ApiProperty({ description: 'Shown once; koda stores only its hash' }) declare token: string;

  static from(record: HeartbeatRecord, token: string, now: Date): HeartbeatCreatedDto {
    return Object.assign(new HeartbeatCreatedDto(), {
      heartbeat: HeartbeatDto.from(record, now),
      token,
    });
  }
}

/** `POST /fleet/heartbeats`: the new heartbeat. */
export class CreateHeartbeatDto {
  @ApiProperty({ maxLength: HEARTBEAT_NAME_MAX, description: 'Trimmed before its length is checked' })
  @Transform(trimName)
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  @MaxLength(HEARTBEAT_NAME_MAX, { message: 'common.validation.maxLength|{"max":80}' })
  @Validate(StorableTextConstraint, { message: 'common.validation.storableText' })
  name!: string;

  @ApiProperty({ minimum: HEARTBEAT_INTERVAL.min, maximum: HEARTBEAT_INTERVAL.max })
  @IsInt({ message: 'common.validation.isInt' })
  @Min(HEARTBEAT_INTERVAL.min, { message: 'common.validation.min|{"min":300}' })
  @Max(HEARTBEAT_INTERVAL.max, { message: 'common.validation.max|{"max":31622400}' })
  intervalSec!: number;

  @ApiProperty({ minimum: HEARTBEAT_GRACE.min, maximum: HEARTBEAT_GRACE.max })
  @IsInt({ message: 'common.validation.isInt' })
  @Min(HEARTBEAT_GRACE.min, { message: 'common.validation.min|{"min":60}' })
  @Max(HEARTBEAT_GRACE.max, { message: 'common.validation.max|{"max":604800}' })
  graceSec!: number;
}

/**
 * `PATCH /fleet/heartbeats/:id`: the fields to change. A field whose value is already stored is
 * left alone, so a body repeating the stored interval and grace period moves nothing.
 *
 * A field is optional only when it is absent (`ValidateIf` on `undefined`, not `@IsOptional`): a
 * body that sends `null` for one is refused with 400 rather than reaching the write with a null.
 */
export class UpdateHeartbeatDto {
  @ApiPropertyOptional({ maxLength: HEARTBEAT_NAME_MAX, description: 'Trimmed before its length is checked' })
  @ValidateIf((_body, value) => value !== undefined)
  @Transform(trimName)
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  @MaxLength(HEARTBEAT_NAME_MAX, { message: 'common.validation.maxLength|{"max":80}' })
  @Validate(StorableTextConstraint, { message: 'common.validation.storableText' })
  name?: string;

  @ApiPropertyOptional({ minimum: HEARTBEAT_INTERVAL.min, maximum: HEARTBEAT_INTERVAL.max })
  @ValidateIf((_body, value) => value !== undefined)
  @IsInt({ message: 'common.validation.isInt' })
  @Min(HEARTBEAT_INTERVAL.min, { message: 'common.validation.min|{"min":300}' })
  @Max(HEARTBEAT_INTERVAL.max, { message: 'common.validation.max|{"max":31622400}' })
  intervalSec?: number;

  @ApiPropertyOptional({ minimum: HEARTBEAT_GRACE.min, maximum: HEARTBEAT_GRACE.max })
  @ValidateIf((_body, value) => value !== undefined)
  @IsInt({ message: 'common.validation.isInt' })
  @Min(HEARTBEAT_GRACE.min, { message: 'common.validation.min|{"min":60}' })
  @Max(HEARTBEAT_GRACE.max, { message: 'common.validation.max|{"max":604800}' })
  graceSec?: number;
}

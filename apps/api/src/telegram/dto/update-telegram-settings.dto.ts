import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsNotEmpty, IsOptional, IsString, Matches } from 'class-validator';

/** `HH:MM` on a 24-hour clock: `07:30`, `23:59`. `24:00` is not a time of day. */
const DIGEST_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * operator-telegram US-008: the settings a change may carry. Every field is optional: only what is
 * supplied is written, and the digest time is recomputed from the switch, the time and the zone.
 */
export interface TelegramSettingsChange {
  minimalText?: boolean;
  digestEnabled?: boolean;
  digestTime?: string;
  timezone?: string;
}

/** US-008: `PATCH /me/telegram` body. The zone is checked by `canonicalTimezone`, which answers 400. */
export class UpdateTelegramSettingsDto implements TelegramSettingsChange {
  @ApiPropertyOptional({ description: 'Send only the title and the link' })
  @IsOptional()
  @IsBoolean({ message: 'common.validation.isBoolean' })
  minimalText?: boolean;

  @ApiPropertyOptional({ description: 'Send the daily digest' })
  @IsOptional()
  @IsBoolean({ message: 'common.validation.isBoolean' })
  digestEnabled?: boolean;

  @ApiPropertyOptional({ example: '07:30', description: 'HH:MM on a 24-hour clock' })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  @Matches(DIGEST_TIME, { message: 'telegram.digestTime' })
  digestTime?: string;

  @ApiPropertyOptional({ example: 'Asia/Singapore', description: 'IANA zone the digest is sent in' })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  @IsNotEmpty({ message: 'common.validation.isNotEmpty' })
  timezone?: string;
}

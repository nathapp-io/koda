import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

const DATE = { type: String, format: 'date-time' } as const;
const NULLABLE_DATE = { type: String, format: 'date-time', nullable: true } as const;

/**
 * operator-telegram US-003: the connected chat as the settings page reads it. `chatId` is never part
 * of the answer — Telegram's chat id is a number of the person's account, and nothing on the page
 * needs it; only the dispatcher that sends a message does, and it reads the store itself.
 */
export interface TelegramLinkSettingsView {
  chatName: string;
  linkedAt: Date;
  blocked: boolean;
  minimalText: boolean;
  digestEnabled: boolean;
  digestTime: string;
  timezone: string;
  digestNextAt: Date | null;
}

/** US-003: `available` (a token is configured) and the expiry of a code that is still waiting. */
export interface TelegramSettingsView {
  available: boolean;
  pendingUntil: Date | null;
  link: TelegramLinkSettingsView | null;
}

/** US-003: the one answer that carries the code, as the link Telegram opens and the command sent by hand. */
export interface TelegramLinkStartView {
  url: string;
  command: string;
  expiresAt: Date;
}

export class TelegramLinkSettingsDto implements TelegramLinkSettingsView {
  @ApiProperty({ example: '@ann' }) declare chatName: string;
  @ApiProperty(DATE) declare linkedAt: Date;
  @ApiProperty({ description: 'Telegram refuses messages to this chat until it is connected again' })
  declare blocked: boolean;
  @ApiProperty({ description: 'Send only a count and a link, no names or titles' }) declare minimalText: boolean;
  @ApiProperty() declare digestEnabled: boolean;
  @ApiProperty({ example: '08:00', description: 'HH:MM on a 24-hour clock' }) declare digestTime: string;
  @ApiProperty({ example: 'Asia/Singapore' }) declare timezone: string;
  @ApiProperty(NULLABLE_DATE) declare digestNextAt: Date | null;
}

export class TelegramSettingsDto implements TelegramSettingsView {
  @ApiProperty({ description: 'Whether this koda has a bot token' }) declare available: boolean;
  @ApiProperty(NULLABLE_DATE) declare pendingUntil: Date | null;
  @ApiProperty({ type: TelegramLinkSettingsDto, nullable: true }) declare link: TelegramLinkSettingsDto | null;
}

export class TelegramLinkStartDto implements TelegramLinkStartView {
  @ApiProperty({ example: 'https://t.me/koda_bot?start=...', description: 'Shown in this answer only' })
  declare url: string;
  @ApiProperty({ example: '/start ...', description: 'Shown in this answer only' }) declare command: string;
  @ApiProperty(DATE) declare expiresAt: Date;
}

/** US-003: `POST /me/telegram/link` body. The zone is checked by `canonicalTimezone`, which answers 400. */
export class TelegramLinkRequestDto {
  @ApiProperty({ example: 'Asia/Singapore', description: 'IANA zone the digest is sent in' })
  @IsString({ message: 'common.validation.isString' })
  @IsNotEmpty({ message: 'common.validation.isNotEmpty' })
  timezone!: string;
}

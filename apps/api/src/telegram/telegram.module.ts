import { Module } from '@nestjs/common';
import { TelegramLinkPoller } from './telegram-link.poller';
import { TelegramSettingsController } from './telegram-settings.controller';

/**
 * operator-telegram US-003: the user-facing Telegram routes. The service they use comes from the global
 * `TelegramCoreModule`, which provides and exports `TelegramSettingsService` beside its client;
 * US-004 adds the code poller.
 */
@Module({
  controllers: [TelegramSettingsController],
  providers: [TelegramLinkPoller],
})
export class TelegramModule {}

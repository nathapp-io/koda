import { Module } from '@nestjs/common';
import { TelegramSettingsController } from './telegram-settings.controller';

/**
 * operator-telegram US-003: the user-facing Telegram routes. The service they use comes from the global
 * `TelegramCoreModule`, which provides and exports `TelegramSettingsService` beside its client; later
 * stories add their system writers (the code poller, the dispatcher) here.
 */
@Module({
  controllers: [TelegramSettingsController],
})
export class TelegramModule {}

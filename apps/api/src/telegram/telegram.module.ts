import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { TelegramDispatcher } from './telegram-dispatcher';
import { TelegramLinkPoller } from './telegram-link.poller';
import { TelegramSettingsController } from './telegram-settings.controller';

/**
 * operator-telegram US-003: the user-facing Telegram routes. The service they use comes from the global
 * `TelegramCoreModule`, which provides and exports `TelegramSettingsService` beside its client;
 * US-004 adds the code poller.
 *
 * US-007 adds `TelegramDispatcher`, which reads a queued row's notification through the delivery
 * service of the core module and the category's Telegram switch through `NotificationPreferencesService`,
 * which `NotificationsModule` exports.
 */
@Module({
  imports: [NotificationsModule],
  controllers: [TelegramSettingsController],
  providers: [TelegramLinkPoller, TelegramDispatcher],
})
export class TelegramModule {}

import { Module } from '@nestjs/common';
import { HomeModule } from '../home/home.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PrismaTelegramDigestRepository } from './prisma-telegram-digest.repository';
import { TELEGRAM_DIGEST_REPOSITORY, TelegramDigestBuilder } from './telegram-digest.builder';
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
 *
 * US-009 adds `TelegramDigestBuilder` and its read repository. The repository token is private to this
 * module, and the builder asks `HomeService` — which `HomeModule` exports — for the Needs you section
 * the home dashboard shows.
 */
@Module({
  imports: [NotificationsModule, HomeModule],
  controllers: [TelegramSettingsController],
  providers: [
    TelegramLinkPoller,
    TelegramDispatcher,
    PrismaTelegramDigestRepository,
    { provide: TELEGRAM_DIGEST_REPOSITORY, useExisting: PrismaTelegramDigestRepository },
    TelegramDigestBuilder,
  ],
})
export class TelegramModule {}

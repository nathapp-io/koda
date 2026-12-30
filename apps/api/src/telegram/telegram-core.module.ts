import { Global, Module } from '@nestjs/common';
import { TELEGRAM_DELIVERY_REPOSITORY, TELEGRAM_LINK_REPOSITORY } from './domain/telegram.domain';
import { PrismaTelegramDeliveryRepository } from './prisma-telegram-delivery.repository';
import { PrismaTelegramLinkRepository } from './prisma-telegram-link.repository';
import { TelegramClient } from './telegram-client';
import { TelegramConnections } from './telegram-connections';
import { TelegramDeliveryService } from './telegram-delivery.service';
import { TelegramDigestScheduler } from './telegram-digest.scheduler';
import { TelegramSettingsService } from './telegram-settings.service';

/**
 * operator-telegram US-001: the Bot API client, global like `EmailCoreModule`, so every module can inject
 * it without importing this one. US-003 adds `TelegramSettingsService`, the settings of a user, which
 * later stories extend (connecting a chat, the settings write). US-005 adds `TelegramConnections`, who
 * has a chat, for the notification preferences and the writer. US-006 adds `TelegramDeliveryService`,
 * the public face of the queued messages. US-008 adds `TelegramDigestScheduler`, the due digests, which
 * the dispatcher's tick calls. A repository token is never exported.
 */
@Global()
@Module({
  providers: [
    TelegramClient,
    PrismaTelegramLinkRepository,
    PrismaTelegramDeliveryRepository,
    { provide: TELEGRAM_LINK_REPOSITORY, useExisting: PrismaTelegramLinkRepository },
    { provide: TELEGRAM_DELIVERY_REPOSITORY, useExisting: PrismaTelegramDeliveryRepository },
    TelegramSettingsService,
    TelegramConnections,
    TelegramDeliveryService,
    TelegramDigestScheduler,
  ],
  exports: [
    TelegramClient,
    TelegramSettingsService,
    TelegramConnections,
    TelegramDeliveryService,
    TelegramDigestScheduler,
  ],
})
export class TelegramCoreModule {}

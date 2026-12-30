import { Global, Module } from '@nestjs/common';
import { TELEGRAM_DELIVERY_REPOSITORY, TELEGRAM_LINK_REPOSITORY } from './domain/telegram.domain';
import { PrismaTelegramDeliveryRepository } from './prisma-telegram-delivery.repository';
import { PrismaTelegramLinkRepository } from './prisma-telegram-link.repository';
import { TelegramClient } from './telegram-client';

/**
 * operator-telegram US-001: the Bot API client, global like `EmailCoreModule`, so every module can inject
 * it without importing this one. Later stories add their Telegram services here; a repository token is
 * never exported.
 */
@Global()
@Module({
  providers: [
    TelegramClient,
    PrismaTelegramLinkRepository,
    PrismaTelegramDeliveryRepository,
    { provide: TELEGRAM_LINK_REPOSITORY, useExisting: PrismaTelegramLinkRepository },
    { provide: TELEGRAM_DELIVERY_REPOSITORY, useExisting: PrismaTelegramDeliveryRepository },
  ],
  exports: [TelegramClient],
})
export class TelegramCoreModule {}

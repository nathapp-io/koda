import { Global, Module } from '@nestjs/common';
import { TelegramClient } from './telegram-client';

/**
 * operator-telegram US-001: the Bot API client, global like `EmailCoreModule`, so every module can inject
 * it without importing this one. Later stories add their Telegram services here; a repository token is
 * never exported.
 */
@Global()
@Module({
  providers: [TelegramClient],
  exports: [TelegramClient],
})
export class TelegramCoreModule {}

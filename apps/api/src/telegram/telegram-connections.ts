import { Inject, Injectable } from '@nestjs/common';
import { ITelegramLinkRepository, TELEGRAM_LINK_REPOSITORY } from './domain/telegram.domain';
import { TelegramClient } from './telegram-client';

/**
 * operator-telegram US-005: who has a chat. A service of the global `TelegramCoreModule`, so a caller
 * that only needs to know whether a user could be reached on Telegram does not reach for a repository.
 *
 * Without a configured bot token nobody is connected, and the repository is not asked.
 */
@Injectable()
export class TelegramConnections {
  constructor(
    @Inject(TELEGRAM_LINK_REPOSITORY) private readonly links: ITelegramLinkRepository,
    private readonly client: TelegramClient,
  ) {}

  /** The users of those asked about whose link exists and is not blocked. */
  async connectedUserIds(userIds: readonly string[]): Promise<ReadonlySet<string>> {
    if (!this.client.configured) return new Set();
    return this.links.connectedUserIds(userIds);
  }
}

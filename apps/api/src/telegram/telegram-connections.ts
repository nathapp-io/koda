import { Inject, Injectable } from '@nestjs/common';
import {
  ITelegramLinkRepository,
  TELEGRAM_LINK_REPOSITORY,
  TelegramLinkRecord,
} from './domain/telegram.domain';
import { TelegramClient } from './telegram-client';

/**
 * operator-telegram US-005: who has a chat. A service of the global `TelegramCoreModule`, so a caller
 * that only needs to know whether a user could be reached on Telegram does not reach for a repository.
 *
 * Without a configured bot token nobody is connected, and the repository is not asked.
 *
 * US-007 adds `find` and `block` for the dispatcher: it reads the chat, the `minimalText` switch and
 * whether the link is blocked, and it blocks the link of a chat Telegram refused. Unlike the read of
 * who is connected, these two pass straight through: the dispatcher only runs with a configured token.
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

  /** The user's one chat and its settings, blocked or not; null when there is no link. */
  find(userId: string): Promise<TelegramLinkRecord | null> {
    return this.links.find(userId);
  }

  /** Blocks the link while it still has this chat, so nothing else is sent to it. */
  block(userId: string, chatId: string, now: Date): Promise<boolean> {
    return this.links.block(userId, chatId, now);
  }
}

import { Inject, Injectable } from '@nestjs/common';
import {
  ITelegramDeliveryRepository,
  NewTelegramNotification,
  TELEGRAM_DELIVERY_REPOSITORY,
  TelegramDeliveryContent,
  TelegramDeliveryEnd,
  TelegramDeliveryKind,
  TelegramDeliveryRow,
} from './domain/telegram.domain';
import { TelegramClient } from './telegram-client';

/**
 * operator-telegram US-006: the public face of the delivery store, provided and exported by the global
 * `TelegramCoreModule`, so `NotificationWriter` (and the dispatcher of US-007) reach queued messages
 * without a repository token leaving the module.
 *
 * `queueNotifications` is a no-op without a configured bot token: with no bot nothing can be sent, so no
 * row is left waiting for one. Every other method is the store's own, passed straight through.
 */
@Injectable()
export class TelegramDeliveryService {
  constructor(
    @Inject(TELEGRAM_DELIVERY_REPOSITORY) private readonly deliveries: ITelegramDeliveryRepository,
    private readonly client: TelegramClient,
  ) {}

  async queueNotifications(rows: ReadonlyArray<NewTelegramNotification>): Promise<void> {
    if (!this.client.configured) return;
    await this.deliveries.queueNotifications(rows);
  }

  claimDue(
    now: Date,
    limit: number,
    kinds: ReadonlyArray<TelegramDeliveryKind>,
  ): Promise<TelegramDeliveryRow[]> {
    return this.deliveries.claimDue(now, limit, kinds);
  }

  /** operator-telegram US-007: what the dispatcher reads of a row before it builds the message. */
  content(row: TelegramDeliveryRow): Promise<TelegramDeliveryContent> {
    return this.deliveries.content(row);
  }

  settle(id: string, end: TelegramDeliveryEnd, now: Date): Promise<void> {
    return this.deliveries.settle(id, end, now);
  }

  retryAt(id: string, dueAt: Date, error: string): Promise<void> {
    return this.deliveries.retryAt(id, dueAt, error);
  }

  release(id: string, dueAt: Date, error: string): Promise<void> {
    return this.deliveries.release(id, dueAt, error);
  }
}

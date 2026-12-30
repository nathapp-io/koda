import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { runAsSystemWriter } from '../action-context/action-context';
import { FLEET_CFG, type IFleetConfig } from '../config/fleet.config';
import { SystemWriter } from '../permissions/system-writer.decorator';
import { TelegramClient, type TelegramUpdate } from './telegram-client';
import { TelegramSettingsService } from './telegram-settings.service';

/** US-004: Telegram is asked about a waiting code every 3 seconds. */
const POLL_INTERVAL_MS = 3_000;
const CONNECTED_TEXT = 'This chat is connected to koda.';

/** Only a text that is exactly `/start <code>`: a code is one non-space token and nothing follows it. */
const START_CODE = /^\/start (\S+)$/;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * operator-telegram US-004: takes the one-time connect code a person sends to the bot while a code
 * waits (`TelegramSettingsService.hasPendingCode`). Everything the bot receives that is not a
 * `/start <code>` from a private chat is ignored and never answered, so the bot tells a stranger nothing.
 */
@Injectable()
@SystemWriter('system.telegram.link')
export class TelegramLinkPoller implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelegramLinkPoller.name);
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  /** The highest `updateId` seen plus one; undefined after a start. Kept in memory (single API instance). */
  private offset: number | undefined = undefined;

  constructor(
    private readonly settings: TelegramSettingsService,
    private readonly client: TelegramClient,
    @Inject(FLEET_CFG) private readonly config: Pick<IFleetConfig, 'sweepEnabled'>,
  ) {}

  onModuleInit(): void {
    if (!this.config.sweepEnabled || !this.client.configured) return;
    this.timer = setInterval(() => {
      void this.poll().catch((error: unknown) => {
        this.logger.error(`Telegram link poll failed: ${messageOf(error)}`);
      });
    }, POLL_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * One tick. A tick that starts while an earlier one still waits on Telegram ends at once, so two
   * polls never stack. The tick runs in the `telegram` system component's context, as the audit entry
   * of a connect names the system writer.
   */
  async poll(now: Date = new Date()): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await runAsSystemWriter(this, () => this.pollOnce(now));
    } finally {
      this.polling = false;
    }
  }

  private async pollOnce(now: Date): Promise<void> {
    if (!(await this.settings.hasPendingCode(now))) return;

    let updates: TelegramUpdate[];
    try {
      updates = await this.client.updates(this.offset);
    } catch (error) {
      // The error of `TelegramClient` names the method and the kind, never the token.
      this.logger.warn(`Telegram updates could not be read: ${messageOf(error)}`);
      return;
    }

    for (const update of updates) {
      const next = update.updateId + 1;
      this.offset = this.offset === undefined ? next : Math.max(this.offset, next);
      await this.handle(update, now);
    }
  }

  /** One update in order; a failure of it is logged and the updates after it still run. */
  private async handle(update: TelegramUpdate, now: Date): Promise<void> {
    const code = this.codeOf(update);
    if (code === null) return;

    let connected: boolean;
    try {
      connected = await this.settings.connectChat(
        { code, chatId: update.chatId, chatName: update.chatName },
        now,
      );
    } catch (error) {
      this.logger.warn(`Telegram chat could not be connected: ${messageOf(error)}`);
      return;
    }
    if (!connected) return;

    try {
      await this.client.sendMessage(update.chatId, CONNECTED_TEXT);
    } catch (error) {
      // The chat stays connected: the user connects again with a new code only when they choose to.
      this.logger.warn(`Telegram confirmation could not be sent: ${messageOf(error)}`);
    }
  }

  /** The code of an exactly `/start <code>` text from a private chat; null for anything else. */
  private codeOf(update: TelegramUpdate): string | null {
    if (update.chatType !== 'private' || update.chatId === '') return null;
    const match = START_CODE.exec(update.text);
    // Require the whole input explicitly, rather than relying on anchor semantics.
    return match === null || match[0] !== update.text ? null : match[1];
  }
}

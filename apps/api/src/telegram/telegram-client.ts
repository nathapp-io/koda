import { Inject, Injectable } from '@nestjs/common';
import { ITelegramConfig, TELEGRAM_CFG } from '../config/telegram.config';

/**
 * operator-telegram US-001: the ways a Bot API call can fail, as plain data so a caller can decide
 * whether to try again (`rate_limited`), stop (`refused`), let the row fail (`rejected`, `unavailable`) or
 * hold everything until the token is corrected (`bot_refused`).
 */
export type TelegramFailure =
  | { kind: 'refused' }                             // 403, or a 4xx whose description says "chat not found"
  | { kind: 'rate_limited'; retryAfterSec: number } // 429
  | { kind: 'bot_refused' }                         // 401 or 404: the token is revoked or wrong, whoever the message is for
  | { kind: 'rejected' }                            // any other 4xx
  | { kind: 'unavailable' };                        // 5xx, a timeout, no connection, a redirect, not JSON

/**
 * The one error `TelegramClient` throws. Its message is `telegram <method>: <kind>` and nothing else, and
 * it carries no `cause`: the token is part of the request URL, and the error of `fetch` can hold the URL.
 */
export class TelegramError extends Error {
  constructor(readonly failure: TelegramFailure, method = 'request') {
    super(`telegram ${method}: ${failure.kind}`);
    this.name = 'TelegramError';
  }
}

export interface TelegramUpdate {
  updateId: number;
  chatId: string;
  chatType: string;
  chatName: string;
  text: string;
}

type TelegramMethod = 'getMe' | 'sendMessage' | 'getUpdates';
type JsonObject = Record<string, unknown>;

const BOT_API_URL = 'https://api.telegram.org/bot';
const REQUEST_TIMEOUT_MS = 10_000;
/** Telegram refuses a longer text; the limit is counted in UTF-16 units, as `String#length` is. */
const MAX_TEXT_UNITS = 4096;
const ELLIPSIS_LINE = '\n…';
const DEFAULT_RETRY_AFTER_SEC = 30;
const UPDATES_LIMIT = 100;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The answer as an object, or null when it was not JSON (a proxy's HTML page, an empty body). */
function parseObject(text: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** `retry_after` of a 429, or 30 seconds when the answer carries no usable one. */
function retryAfterSec(answer: JsonObject | null): number {
  const parameters = answer?.['parameters'];
  const raw = isObject(parameters) ? parameters['retry_after'] : undefined;
  const value =
    typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  return Number.isFinite(value) && value > 0 ? Math.ceil(value) : DEFAULT_RETRY_AFTER_SEC;
}

/** A non-2xx answer as one of the failures; null for a 2xx. */
function failureFor(status: number, answer: JsonObject | null): TelegramFailure | null {
  if (status >= 200 && status < 300) return null;
  if (status === 429) return { kind: 'rate_limited', retryAfterSec: retryAfterSec(answer) };
  if (status === 403) return { kind: 'refused' };
  // Telegram answers 401 for a revoked token and 404 for a malformed one; a missing chat is a 400.
  if (status === 401 || status === 404) return { kind: 'bot_refused' };
  if (status >= 400 && status < 500) {
    const description = typeof answer?.['description'] === 'string' ? answer['description'] : '';
    // Telegram answers a deleted or never-seen chat with 400 "Bad Request: chat not found". Sending again
    // cannot help: the link is dead until the user connects a chat again.
    return /chat not found/i.test(description) ? { kind: 'refused' } : { kind: 'rejected' };
  }
  // 3xx (a redirect is never followed), 5xx and anything else: the Bot API did not answer.
  return { kind: 'unavailable' };
}

/** A chat's name: its `@username`, or else its first and last name. */
function chatName(chat: JsonObject): string {
  const username = typeof chat['username'] === 'string' ? chat['username'].trim().replace(/^@/, '') : '';
  if (username !== '') return `@${username}`;
  return [chat['first_name'], chat['last_name']]
    .filter((name): name is string => typeof name === 'string' && name.trim() !== '')
    .map((name) => name.trim())
    .join(' ');
}

/** One update of `getUpdates`: an update that is not a text message keeps its id and answers empty fields. */
function toUpdate(update: JsonObject, updateId: number): TelegramUpdate {
  const message = isObject(update['message']) ? update['message'] : null;
  const chat = message !== null && isObject(message['chat']) ? message['chat'] : null;
  const chatId = chat?.['id'];
  return {
    updateId,
    chatId: typeof chatId === 'number' || typeof chatId === 'string' ? String(chatId) : '',
    chatType: chat !== null && typeof chat['type'] === 'string' ? chat['type'] : '',
    chatName: chat === null ? '' : chatName(chat),
    text: message !== null && typeof message['text'] === 'string' ? message['text'] : '',
  };
}

/**
 * A text Telegram will take: over 4096 UTF-16 units, whole lines go from its end until the rest and a
 * last line `…` fit. Lines are never cut: a line that alone is over the budget is dropped whole, so a
 * text whose first line is that long answers the `…` line alone.
 */
function fitText(text: string): string {
  if (text.length <= MAX_TEXT_UNITS) return text;
  const lines = text.split('\n');
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const next = used + (kept.length === 0 ? 0 : 1) + line.length;
    if (next + ELLIPSIS_LINE.length > MAX_TEXT_UNITS) break;
    kept.push(line);
    used = next;
  }
  if (kept.length === 0) return '…';
  return `${kept.join('\n')}${ELLIPSIS_LINE}`;
}

/**
 * operator-telegram US-001: the Bot API over HTTPS. Every call is a POST of a JSON body, bounded by 10
 * seconds and never following a redirect (the token is part of the URL, so a redirect would hand it on).
 * Failures arrive as a `TelegramError` whose message names the method and the kind, never the token.
 */
@Injectable()
export class TelegramClient {
  /** `getMe`'s username, kept for the life of the process once Telegram has answered it. */
  private username: string | null = null;

  constructor(@Inject(TELEGRAM_CFG) private readonly config: ITelegramConfig) {}

  get configured(): boolean {
    return this.config.botToken !== null;
  }

  /** The bot's username, from `getMe`: asked again after a failure, cached after a success. */
  async botUsername(): Promise<string> {
    if (this.username !== null) return this.username;
    const result = await this.call('getMe', {});
    const username = isObject(result) && typeof result['username'] === 'string' ? result['username'] : '';
    if (username === '') throw new TelegramError({ kind: 'unavailable' }, 'getMe');
    this.username = username;
    return username;
  }

  /** Plain text, without a `parse_mode`, so that no title can be read as markup. */
  async sendMessage(chatId: string, text: string): Promise<void> {
    await this.call('sendMessage', {
      chat_id: chatId,
      text: fitText(text),
      link_preview_options: { is_disabled: true },
    });
  }

  /**
   * The updates Telegram holds, from `offset`. `timeout: 0` on purpose: koda asks only while a code waits,
   * so the call never lingers waiting for a message that may not come.
   */
  async updates(offset: number | undefined): Promise<TelegramUpdate[]> {
    const body: JsonObject = { timeout: 0, limit: UPDATES_LIMIT, allowed_updates: ['message'] };
    if (offset !== undefined) body['offset'] = offset;
    const result = await this.call('getUpdates', body);
    if (!Array.isArray(result)) throw new TelegramError({ kind: 'unavailable' }, 'getUpdates');
    return result
      .filter(isObject)
      .filter((update) => typeof update['update_id'] === 'number')
      .map((update) => toUpdate(update, update['update_id'] as number));
  }

  /** One Bot API call: POST a JSON body, read the answer and map what it says onto the failures. */
  private async call(method: TelegramMethod, body: JsonObject): Promise<unknown> {
    const token = this.config.botToken;
    if (token === null) throw new TelegramError({ kind: 'unavailable' }, method);

    let status: number;
    let text: string;
    try {
      const response = await fetch(`${BOT_API_URL}${token}/${method}`, {
        method: 'POST',
        redirect: 'manual',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = response.status;
      // The timeout signal bounds the whole exchange: a provider that stalls mid-body lands here too.
      text = await response.text();
    } catch {
      // The error of `fetch` carries the URL, and the URL carries the token: it is dropped, not kept as a cause.
      throw new TelegramError({ kind: 'unavailable' }, method);
    }

    const answer = parseObject(text);
    const failure = failureFor(status, answer);
    if (failure !== null) throw new TelegramError(failure, method);
    if (answer === null || answer['ok'] !== true) throw new TelegramError({ kind: 'unavailable' }, method);
    return answer['result'];
  }
}

/**
 * operator-telegram: the wire types of the user's Telegram chat (`me/telegram` routes, US-003).
 * The chat id is never part of an answer, so nothing here holds one.
 */

/** `GET /me/telegram` and `POST|DELETE /me/telegram/link`. */
export const TELEGRAM_SETTINGS_PATH = '/me/telegram'
export const TELEGRAM_LINK_PATH = '/me/telegram/link'

/** The connected chat's settings, without its id. */
export interface TelegramLinkSettings {
  chatName: string
  linkedAt: string
  /** Telegram refused a message to this chat: it is connected and gets nothing until it is connected again. */
  blocked: boolean
  minimalText: boolean
  digestEnabled: boolean
  /** `HH:MM` on a 24-hour clock. */
  digestTime: string
  timezone: string
  digestNextAt: string | null
}

export interface TelegramSettingsView {
  /** Whether this koda has a bot token at all. */
  available: boolean
  /** The expiry of a code that is still waiting, or null. A reload does not bring the code back. */
  pendingUntil: string | null
  link: TelegramLinkSettings | null
}

/** The one answer that carries the code: the link Telegram opens and the command a person sends by hand. */
export interface TelegramLinkStartView {
  url: string
  command: string
  expiresAt: string
}

/**
 * operator-telegram US-008/US-012: `PATCH /me/telegram` body. Only what is supplied is written; the
 * answer is the whole settings view again, with the digest time recomputed by the API.
 */
export interface TelegramSettingsChange {
  minimalText?: boolean
  digestEnabled?: boolean
  /** `HH:MM` on a 24-hour clock. */
  digestTime?: string
  timezone?: string
}

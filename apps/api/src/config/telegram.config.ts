import { registerAs } from '@nestjs/config';

export const TELEGRAM_CFG = 'telegram';

/** The token BotFather hands out: digits, a colon, then at least 30 characters of the secret. */
const BOT_TOKEN_RE = /^\d+:[A-Za-z0-9_-]{30,}$/;

export interface ITelegramConfig {
  botToken: string | null;
}

/**
 * operator-telegram US-001: a blank `TELEGRAM_BOT_TOKEN` means Telegram is off. A value that is not a
 * bot token refuses the start, and so does a token without `WEB_PUBLIC_URL`, because every message
 * carries a link. Both errors name the variable and never its value: the token is a credential, and
 * `env.validation.ts` declares it as a plain optional string for the same reason (a failed Joi pattern
 * prints the value).
 */
export const telegramConfig = registerAs(TELEGRAM_CFG, (): ITelegramConfig => {
  const botToken = process.env['TELEGRAM_BOT_TOKEN']?.trim();
  if (!botToken) return { botToken: null };
  if (!BOT_TOKEN_RE.test(botToken)) throw new Error('TELEGRAM_BOT_TOKEN must be a bot token from BotFather');
  if (!process.env['WEB_PUBLIC_URL']?.trim()) {
    throw new Error('WEB_PUBLIC_URL is required when TELEGRAM_BOT_TOKEN is set');
  }
  return { botToken };
});

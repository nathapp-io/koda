import { restoreEnvAfterEach } from '../common/test-helpers/restore-env';
import { APP_CONFIG_LOAD } from './app-config.module';
import { ITelegramConfig, TELEGRAM_CFG, telegramConfig } from './telegram.config';

const KEYS = ['TELEGRAM_BOT_TOKEN', 'WEB_PUBLIC_URL'];

/** The example token from the Bot API documentation: 9 digits, a colon, 34 secret characters. */
const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const WEB_URL = 'https://koda.example';

/** Runs the factory against exactly this environment; `restoreEnvAfterEach` puts the rest back. */
function withEnv(env: Record<string, string | undefined>): ITelegramConfig {
  for (const key of KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return telegramConfig();
}

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the configuration to refuse the start');
}

describe('telegramConfig (operator-telegram US-001)', () => {
  restoreEnvAfterEach();

  it('AC-1: a blank TELEGRAM_BOT_TOKEN means Telegram is off', () => {
    expect(withEnv({ TELEGRAM_BOT_TOKEN: '' })).toEqual({ botToken: null });
    expect(withEnv({ TELEGRAM_BOT_TOKEN: '   ' })).toEqual({ botToken: null });
    expect(withEnv({})).toEqual({ botToken: null });
  });

  it('AC-2: a malformed token refuses the start, names the variable and never its value', () => {
    const malformed = ['123456789:tooshort', 'not-a-bot-token', '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw!', ':AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'];

    for (const token of malformed) {
      const message = messageOf(() => withEnv({ TELEGRAM_BOT_TOKEN: token, WEB_PUBLIC_URL: WEB_URL }));
      expect(message).toContain('TELEGRAM_BOT_TOKEN');
      expect(message).not.toContain(token);
    }
  });

  it('AC-3: a well-formed token without WEB_PUBLIC_URL refuses the start and names WEB_PUBLIC_URL', () => {
    const message = messageOf(() => withEnv({ TELEGRAM_BOT_TOKEN: TOKEN }));
    expect(message).toContain('WEB_PUBLIC_URL');

    expect(withEnv({ TELEGRAM_BOT_TOKEN: TOKEN, WEB_PUBLIC_URL: WEB_URL })).toEqual({ botToken: TOKEN });
  });

  it('is registered in the app config load array next to emailConfig', () => {
    expect(TELEGRAM_CFG).toBe('telegram');
    expect(APP_CONFIG_LOAD).toContain(telegramConfig);
  });
});

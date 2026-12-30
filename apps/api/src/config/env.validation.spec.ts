import { readFileSync } from 'fs';
import { join } from 'path';
import { validate } from './env.validation';

const REQUIRED = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  JWT_SECRET: 'j'.repeat(32),
  JWT_REFRESH_SECRET: 'r'.repeat(32),
  API_KEY_SECRET: 'k'.repeat(32),
};

/** 31 characters: one short of the production floor (review US-004). */
const ONE_SHORT = 'x'.repeat(31);

describe('env validation', () => {
  it('does not inject a DATABASE_PROVIDER default', () => {
    const out = validate({ ...REQUIRED });
    expect(out).not.toHaveProperty('DATABASE_PROVIDER');
  });

  it('still requires DATABASE_URL', () => {
    const { DATABASE_URL: _omit, ...withoutUrl } = REQUIRED;
    expect(() => validate(withoutUrl)).toThrow();
  });

  it('rejects LIVE_HEARTBEAT_MS below 100 and accepts 100', () => {
    expect(() => validate({ ...REQUIRED, LIVE_HEARTBEAT_MS: '99' })).toThrow();
    expect(() => validate({ ...REQUIRED, LIVE_HEARTBEAT_MS: '100' })).not.toThrow();
  });

  it('rejects non-digit heartbeat values Joi.number() would coerce', () => {
    expect(() => validate({ ...REQUIRED, LIVE_HEARTBEAT_MS: '1e3' })).toThrow();
    expect(() => validate({ ...REQUIRED, LIVE_HEARTBEAT_MS: '100.0' })).toThrow();
  });

  it('AC-8: rejects a GitHub App webhook secret shorter than 16 characters', () => {
    expect(() => validate({ ...REQUIRED, GITHUB_APP_WEBHOOK_SECRET: 'x'.repeat(15) })).toThrow('GITHUB_APP_WEBHOOK_SECRET');
  });

  it('AC-9: rejects a PR review tick below 10000 ms', () => {
    expect(() => validate({ ...REQUIRED, FLEET_PR_REVIEW_TICK_MS: '5000' })).toThrow('FLEET_PR_REVIEW_TICK_MS');
  });

  it('rejects out-of-range PR review polling and dispatch settings', () => {
    expect(() => validate({ ...REQUIRED, FLEET_PR_REVIEW_POLL_MS: '59999' })).toThrow();
    expect(() => validate({ ...REQUIRED, FLEET_PR_REVIEW_MAX_DISPATCH: '0' })).toThrow();
  });

  /**
   * US-003: `FLEET_PR_REVIEW_DISPATCH_WINDOW_MS` restores the pre-#584 review ceiling as a setting, so the
   * span the dispatch budget is counted over refuses boot outside a minute and an hour.
   */
  it('US-003 AC-12: rejects a PR review dispatch window below 60000 ms', () => {
    expect(() => validate({ ...REQUIRED, FLEET_PR_REVIEW_DISPATCH_WINDOW_MS: '59999' })).toThrow(
      'FLEET_PR_REVIEW_DISPATCH_WINDOW_MS',
    );
  });

  it('US-003 AC-13: rejects a PR review dispatch window beyond 3600000 ms', () => {
    expect(() => validate({ ...REQUIRED, FLEET_PR_REVIEW_DISPATCH_WINDOW_MS: '3600001' })).toThrow(
      'FLEET_PR_REVIEW_DISPATCH_WINDOW_MS',
    );
  });

  it('US-003 AC-14: accepts a PR review dispatch window of 60000 ms and keeps the number', () => {
    expect(() => validate({ ...REQUIRED, FLEET_PR_REVIEW_DISPATCH_WINDOW_MS: '60000' })).not.toThrow();
    expect(validate({ ...REQUIRED, FLEET_PR_REVIEW_DISPATCH_WINDOW_MS: '60000' }).FLEET_PR_REVIEW_DISPATCH_WINDOW_MS).toBe(
      60_000,
    );
  });

  describe('placeholder secrets (review E/SEC-3)', () => {
    const PLACEHOLDER_KEYS = ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'API_KEY_SECRET'] as const;

    it.each(PLACEHOLDER_KEYS)('rejects a change-me %s when ENV_NAME is production', (key) => {
      expect(() =>
        validate({ ...REQUIRED, ENV_NAME: 'production', [key]: 'change-me-in-production-placeholder-secret' }),
      ).toThrow(key);
    });

    it.each(PLACEHOLDER_KEYS)('rejects a change-me %s when NODE_ENV is production', (key) => {
      expect(() => validate({ ...REQUIRED, NODE_ENV: 'production', [key]: 'change-me-secret-that-is-long-enough' })).toThrow(
        key,
      );
    });

    it('rejects the placeholder regardless of case', () => {
      expect(() =>
        validate({ ...REQUIRED, ENV_NAME: 'production', JWT_SECRET: 'CHANGE-ME-SECRET-THAT-IS-LONG-ENOUGH' }),
      ).toThrow('JWT_SECRET');
    });

    it('accepts real secrets in production', () => {
      expect(() => validate({ ...REQUIRED, ENV_NAME: 'production' })).not.toThrow();
    });

    it('accepts a change-me secret outside production (dev compose defaults)', () => {
      expect(() => validate({ ...REQUIRED, JWT_SECRET: 'change-me-dev', JWT_REFRESH_SECRET: 'change-me-dev-refresh' })).not.toThrow();
    });
  });

  describe('secret length floor (review US-004)', () => {
    const KEYS = ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'API_KEY_SECRET'] as const;

    it.each(KEYS)('rejects a 31-character %s when NODE_ENV is production', (key) => {
      expect(() => validate({ ...REQUIRED, NODE_ENV: 'production', [key]: ONE_SHORT })).toThrow(key);
    });

    it('rejects a 31-character JWT_SECRET when ENV_NAME is production (Dockerfile path)', () => {
      expect(() => validate({ ...REQUIRED, ENV_NAME: 'production', JWT_SECRET: ONE_SHORT })).toThrow('JWT_SECRET');
    });

    it('accepts three distinct 32-character secrets in production', () => {
      expect(() => validate({ ...REQUIRED, NODE_ENV: 'production' })).not.toThrow();
    });

    it('accepts one-character secrets outside production (dev and test)', () => {
      const short = { ...REQUIRED, NODE_ENV: 'test', JWT_SECRET: 'a', JWT_REFRESH_SECRET: 'b', API_KEY_SECRET: 'c' };
      expect(() => validate(short)).not.toThrow();
    });

    it('never echoes the secret value in the length error', () => {
      const value = 'Zq7-tell-tale-value'.padEnd(31, 'Z');
      let message = '';
      try {
        validate({ ...REQUIRED, NODE_ENV: 'production', JWT_SECRET: value });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }

      expect(message).toContain('JWT_SECRET');
      expect(message).not.toContain(value);
      expect(message).not.toContain('Zq7-tell-tale-value');
    });
  });

  it('AC-7: rejects approval retention beyond 3650 days and identifies the variable', () => {
    expect(() => validate({ ...REQUIRED, APPROVAL_RETENTION_DAYS: '4000' })).toThrow('APPROVAL_RETENTION_DAYS');
  });

  // thread-images US-010: THREAD_IMAGE_RETENTION_DAYS is validated like the other retention windows,
  // so a nonsense value refuses boot instead of surprising the nightly purge.
  it('AC-11 (thread-images US-010): validates the thread image retention window', () => {
    expect(() => validate({ ...REQUIRED, THREAD_IMAGE_RETENTION_DAYS: '4000' })).toThrow('THREAD_IMAGE_RETENTION_DAYS');
    expect(() => validate({ ...REQUIRED, THREAD_IMAGE_RETENTION_DAYS: '90' })).not.toThrow();
  });

  it('accepts empty SMTP_URL / EMAIL_FROM / WEB_PUBLIC_URL as "email off" (S4b review I1)', () => {
    expect(() => validate({ ...REQUIRED, SMTP_URL: '', EMAIL_FROM: '', WEB_PUBLIC_URL: '' })).not.toThrow();
  });

  // operator-telegram US-001: the token's format is checked in telegram.config.ts, because a failed Joi
  // pattern prints the value and the token is a credential. Here the variable is only an optional string,
  // blank or not, and the value is kept as it came.
  it('accepts a blank or malformed TELEGRAM_BOT_TOKEN and keeps the value as it came', () => {
    for (const value of ['', '   ', 'not-a-bot-token']) {
      expect(() => validate({ ...REQUIRED, TELEGRAM_BOT_TOKEN: value })).not.toThrow();
      expect(validate({ ...REQUIRED, TELEGRAM_BOT_TOKEN: value }).TELEGRAM_BOT_TOKEN).toBe(value);
    }
  });

  /**
   * Review B1: the deployment example documents the three secrets as copy-paste `.env` lines. A placeholder that
   * passed validation would let an operator boot a public deployment with a documented secret, so every value the
   * README shows must be one production validation refuses.
   */
  describe('the deployment example cannot boot unchanged (review B1)', () => {
    const readme = readFileSync(join(__dirname, '../../../../deployments/example/README.md'), 'utf8');
    const documented = (key: string): string => {
      const match = new RegExp(`^${key}=([^\\s#]+)`, 'm').exec(readme);
      if (!match) throw new Error(`deployments/example/README.md documents no ${key}`);
      return match[1];
    };

    it.each(['JWT_SECRET', 'JWT_REFRESH_SECRET', 'API_KEY_SECRET'] as const)(
      'names a %s production validation refuses',
      (key) => {
        expect(() => validate({ ...REQUIRED, ENV_NAME: 'production', [key]: documented(key) })).toThrow(key);
      },
    );
  });
});

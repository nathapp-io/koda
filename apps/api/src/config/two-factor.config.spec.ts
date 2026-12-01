/**
 * account-2fa US-001 — the `TWO_FACTOR_ENCRYPTION_KEY` namespace, its env validation and the
 * `TWO_FACTOR_CFG` bridge, without a database.
 *
 * AC-1..AC-3 exercise the factory and `env.validation` directly; AC-4 compiles `ConfigBridgeModule`
 * over the config registration `AppModule` itself loads, the same shape as
 * `config-bridge.module.spec.ts` (webhook) and `provider-credentials.config.spec.ts`.
 */
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { restoreEnvAfterEach } from '../common/test-helpers/restore-env';
import { APP_CONFIG_LOAD } from './app-config.module';
import { ConfigBridgeModule } from './config-bridge.module';
import { validate } from './env.validation';
import { ITwoFactorConfig, TWO_FACTOR_CFG, twoFactorConfig } from './two-factor.config';

const KEY = 'TWO_FACTOR_ENCRYPTION_KEY';
const MASTER_KEY = '0123456789abcdef'.repeat(4);

/** The minimum env `env.validation` needs before it looks at the 2FA key. */
const REQUIRED = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  JWT_SECRET: 's',
  JWT_REFRESH_SECRET: 'r',
  API_KEY_SECRET: 'k',
};

describe('two-factor env + config', () => {
  restoreEnvAfterEach();

  describe('twoFactor namespace', () => {
    it('AC-1: exposes encryptionKey undefined when TWO_FACTOR_ENCRYPTION_KEY is unset', () => {
      delete process.env[KEY];

      expect(twoFactorConfig().encryptionKey).toBeUndefined();
    });

    it('AC-2: exposes encryptionKey from a 64 hex character TWO_FACTOR_ENCRYPTION_KEY', () => {
      process.env[KEY] = MASTER_KEY;

      expect(twoFactorConfig().encryptionKey).toBe(MASTER_KEY);
    });

    it('registers under the namespace named in the brief', () => {
      expect(TWO_FACTOR_CFG).toBe('twoFactor');
      expect(twoFactorConfig()).toBeDefined();
    });
  });

  describe('TWO_FACTOR_ENCRYPTION_KEY validation', () => {
    it('AC-3: refuses a TWO_FACTOR_ENCRYPTION_KEY of 63 hex characters', () => {
      expect(() => validate({ ...REQUIRED, [KEY]: MASTER_KEY.slice(0, 63) })).toThrow(KEY);
    });

    it('AC-3: accepts a missing key and a full 64 hex character key', () => {
      expect(() => validate({ ...REQUIRED })).not.toThrow();
      expect(() => validate({ ...REQUIRED, [KEY]: MASTER_KEY })).not.toThrow();
    });

    it('AC-3: refuses a 64-character key that is not hex', () => {
      expect(() => validate({ ...REQUIRED, [KEY]: 'z'.repeat(64) })).toThrow(KEY);
    });
  });
});

describe('US-001 AC-4: ConfigBridgeModule TWO_FACTOR_CFG', () => {
  let moduleRef: TestingModule | undefined;

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
  });

  it('AC-4: resolves TWO_FACTOR_CFG to an object with an encryptionKey property', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        // `isGlobal: true` so the `ConfigService` ConfigBridgeModule injects resolves; every sibling
        // namespace is in the load array because ConfigBridgeModule's providers are instantiated
        // eagerly at compile time and throw when their own config is missing.
        await ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: APP_CONFIG_LOAD }),
        ConfigBridgeModule,
      ],
    }).compile();

    // `strict: false` returns undefined for an unregistered token instead of throwing, so a missing
    // provider surfaces as this assertion rather than a resolution error.
    const cfg = moduleRef.get<ITwoFactorConfig>(TWO_FACTOR_CFG, { strict: false });

    expect(cfg).toBeDefined();
    expect(cfg).toHaveProperty('encryptionKey');
    expect(cfg?.encryptionKey).toBe(process.env[KEY]);
  });

  it('AC-4: the bridge carries the value read from TWO_FACTOR_ENCRYPTION_KEY', async () => {
    const saved = process.env[KEY];
    process.env[KEY] = MASTER_KEY;
    try {
      const configModule = await ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: APP_CONFIG_LOAD });
      moduleRef = await Test.createTestingModule({ imports: [configModule, ConfigBridgeModule] }).compile();

      const cfg = moduleRef.get<ITwoFactorConfig>(TWO_FACTOR_CFG);

      expect(cfg.encryptionKey).toBe(MASTER_KEY);
    } finally {
      if (saved === undefined) delete process.env[KEY];
      else process.env[KEY] = saved;
    }
  });
});

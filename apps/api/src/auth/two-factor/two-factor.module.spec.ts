import { Global, Module } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { PrismaService } from '@nathapp/nestjs-prisma';
import {
  OtpLibTwoFactorAuthProvider,
  TWO_FACTOR_AUTH_MODULE_OPTIONS,
  TWO_FACTOR_AUTH_PROVIDER,
  TWO_FACTOR_PROVIDERS_MAP,
  TwoFactorSettingProvider,
  TwoFactorType,
  type TwoFactorAuthModuleOptions,
} from '@nathapp/nestjs-auth-2fa';
import type { PrismaClient } from '../../generated/prisma/client';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ITwoFactorConfig, TWO_FACTOR_CFG } from '../../config/two-factor.config';
import { TwoFactorModule } from './two-factor.module';
import { KodaTwoFactorSettingProvider } from './koda-two-factor-setting.provider';
import { PrismaTotpReplayStore } from './prisma-totp-replay.store';
import { PrismaTwoFactorRepository } from './prisma-two-factor.repository';

/**
 * account-2fa US-001 — the DI contract of the 2FA registration, without a database.
 *
 * `bun run test` runs without Postgres, so the wiring the later stories and the sign-in path depend on
 * must be checked here (`.nax/rules/api-testing.md`): the library's provider tokens resolve, the options
 * the factory built are the ones the guards read, and the setting provider is koda's.
 */

const mockTransactionManager: ITransactionManager = {
  run: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  getClient: () => ({}) as never,
  isInTransaction: () => false,
};

const mockPrismaService = { client: {} } as unknown as PrismaService<PrismaClient>;

/** The 2FA key as a deployment sets it: 64 hex characters. */
const mockTwoFactorConfig: ITwoFactorConfig = { encryptionKey: '0123456789abcdef'.repeat(4) };

/**
 * What the application provides globally: `PrismaService`/`TRANSACTION_MANAGER` from
 * `PrismaModule.forRoot`, `TWO_FACTOR_CFG` from `ConfigBridgeModule` (which `TwoFactorStoreModule`
 * deliberately does not import — see its comment), and `AuditRecorder` from the global `AuditLogModule`
 * that `TwoFactorService` (US-003) records the enable with.
 */
@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: mockPrismaService },
    { provide: TRANSACTION_MANAGER, useValue: mockTransactionManager },
    { provide: TWO_FACTOR_CFG, useValue: mockTwoFactorConfig },
    {
      provide: AuditRecorder,
      useValue: { audited: vi.fn(), record: vi.fn(), isInTransaction: vi.fn(() => false) },
    },
  ],
  exports: [PrismaService, TRANSACTION_MANAGER, TWO_FACTOR_CFG, AuditRecorder],
})
class GlobalStubsModule {}

describe('TwoFactorModule', () => {
  let moduleRef: TestingModule;

  beforeEach(async () => {
    moduleRef = await Test.createTestingModule({ imports: [GlobalStubsModule, TwoFactorModule] }).compile();
  });

  afterEach(async () => {
    await moduleRef?.close();
  });

  it('AC-5: resolves TWO_FACTOR_AUTH_PROVIDER to the otplib TOTP provider', () => {
    expect(moduleRef.get(TWO_FACTOR_AUTH_PROVIDER)).toBeInstanceOf(OtpLibTwoFactorAuthProvider);
  });

  it('AC-5: the provider map offers TOTP through the same instance', () => {
    const map = moduleRef.get<Map<TwoFactorType, unknown>>(TWO_FACTOR_PROVIDERS_MAP);

    expect(map.get(TwoFactorType.TOTP)).toBe(moduleRef.get(TWO_FACTOR_AUTH_PROVIDER));
  });

  it('AC-6: resolves TwoFactorSettingProvider to KodaTwoFactorSettingProvider', () => {
    expect(moduleRef.get(TwoFactorSettingProvider)).toBeInstanceOf(KodaTwoFactorSettingProvider);
  });

  it('AC-7: resolves the module options the guards read', () => {
    const options = moduleRef.get<TwoFactorAuthModuleOptions>(TWO_FACTOR_AUTH_MODULE_OPTIONS);

    expect(options.enabled).toBe(true);
    expect(options.type).toBe(TwoFactorType.TOTP);
    expect(options.issuer).toBe('Koda');
    expect(options.guardOptions).toEqual({ from: 'body', field: '2fa' });
    expect(options.replayStore).toBeInstanceOf(PrismaTotpReplayStore);
  });

  it('AC-7: the replay store is the store module’s instance, not a copy', () => {
    const options = moduleRef.get<TwoFactorAuthModuleOptions>(TWO_FACTOR_AUTH_MODULE_OPTIONS);

    expect(options.replayStore).toBe(moduleRef.get(PrismaTotpReplayStore));
  });

  it('keeps the repository module-private: it resolves inside the store module only', () => {
    // The store module provides the repository (the library factory imports that module for the store),
    // and TwoFactorModule re-exports only the library module.
    expect(moduleRef.get(PrismaTwoFactorRepository, { strict: false })).toBeInstanceOf(
      PrismaTwoFactorRepository,
    );
    const exported: unknown[] = Reflect.getMetadata('exports', TwoFactorModule) ?? [];
    expect(exported.some((entry) => entry === PrismaTwoFactorRepository)).toBe(false);
  });
});

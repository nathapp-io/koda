import { Module } from '@nestjs/common';
import {
  TwoFactorAuthModule,
  TwoFactorType,
  type TwoFactorAuthModuleOptionsWithoutProvider,
} from '@nathapp/nestjs-auth-2fa';
import { AuthRepositoryModule } from '../auth-repository.module';
import { CurrentPasswordGuard } from './current-password.guard';
import { KodaTwoFactorSettingProvider } from './koda-two-factor-setting.provider';
import { PrismaTotpReplayStore } from './prisma-totp-replay.store';
import { RecoveryCodeService } from './recovery-code.service';
import { TwoFactorStoreModule } from './two-factor-store.module';
import { TwoFactorService } from './two-factor.service';

/**
 * account-2fa US-001 — registers `@nathapp/nestjs-auth-2fa` for koda.
 *
 * `registerAsync` resolves its factory and its setting provider from the `imports` of *that call*, not
 * from the enclosing module, so `TwoFactorStoreModule` is imported twice: once here and once inside the
 * registration. `AuthModule` imports this module; the later account stories add their services, guards and
 * the controller to it (spec §"US-001").
 *
 * The options are the library's: TOTP only, issuer `Koda`, one step of clock drift either way, and the
 * database-backed replay store so a code reused on another API instance is still refused. `2fa` in the
 * request body is how a guarded call presents its code.
 *
 * US-002 adds the account surface's three providers: `TwoFactorService` (status and setup),
 * `RecoveryCodeService` (the unused-code count) and `CurrentPasswordGuard` (the step-up `AuthModule`'s
 * controller lists after `RequiresGuard`). They are exported because the controller lives in `AuthModule`.
 * `AuthRepositoryModule` is the guard's one dependency — the same module `AuthModule` already imports, so
 * this adds no layer between auth and its repository.
 */
@Module({
  imports: [
    TwoFactorStoreModule,
    AuthRepositoryModule,
    TwoFactorAuthModule.registerAsync({
      imports: [TwoFactorStoreModule],
      inject: [PrismaTotpReplayStore],
      useFactory: (replayStore: PrismaTotpReplayStore): TwoFactorAuthModuleOptionsWithoutProvider => ({
        enabled: true,
        type: TwoFactorType.TOTP,
        issuer: 'Koda',
        window: 1,
        replayProtection: true,
        replayStore,
        guardOptions: { from: 'body', field: '2fa' },
      }),
      twoFactorSettingProvider: { useExisting: KodaTwoFactorSettingProvider },
    }),
  ],
  providers: [TwoFactorService, RecoveryCodeService, CurrentPasswordGuard],
  exports: [TwoFactorAuthModule, TwoFactorService, RecoveryCodeService, CurrentPasswordGuard],
})
export class TwoFactorModule {}

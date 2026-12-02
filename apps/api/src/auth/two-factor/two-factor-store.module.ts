import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { KodaTwoFactorSettingProvider } from './koda-two-factor-setting.provider';
import { PrismaTotpReplayStore } from './prisma-totp-replay.store';
import { PrismaTwoFactorRepository } from './prisma-two-factor.repository';
import { RecoveryCodeService } from './recovery-code.service';

/**
 * account-2fa US-001 — the 2FA data layer, a leaf module.
 *
 * It imports `PrismaModule` and nothing else, so it adds no edge to the module graph. It has to be its
 * own module because `TwoFactorAuthModule.registerAsync` resolves its factory and its setting provider
 * from *that call's* `imports` only — the same reason `AuthSessionsModule` exists.
 *
 * `TWO_FACTOR_CFG` arrives from the global `ConfigBridgeModule`, exactly as `PROVIDER_CREDENTIALS_CFG`
 * reaches `ProviderCredentialsModule`; importing the bridge here would drag its nine eager config
 * factories into every module spec that reaches `AuthModule`, and each of them refuses a graph that does
 * not load every namespace.
 *
 * The repository is exported so the library module can reach the two providers built on it; it is never
 * imported by a consumer module (spec §"US-001": do not expose it as a business interface).
 *
 * `RecoveryCodeService` lives here rather than in `TwoFactorModule` from two-factor core-guard US-002 on:
 * the library's recovery store is one of the things the `registerAsync` factory has to inject, and that
 * factory resolves only what this module exports. `TwoFactorModule` imports it from here — it neither
 * declares nor re-exports it.
 */
@Module({
  imports: [PrismaModule],
  providers: [
    PrismaTwoFactorRepository,
    PrismaTotpReplayStore,
    KodaTwoFactorSettingProvider,
    RecoveryCodeService,
  ],
  exports: [
    PrismaTwoFactorRepository,
    PrismaTotpReplayStore,
    KodaTwoFactorSettingProvider,
    RecoveryCodeService,
  ],
})
export class TwoFactorStoreModule {}

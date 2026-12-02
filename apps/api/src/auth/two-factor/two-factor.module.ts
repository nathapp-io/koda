import { Module } from '@nestjs/common';
import {
  TwoFactorAuthModule,
  TwoFactorForceGuard,
  TwoFactorType,
  recoveryCodeIsWellFormed,
  type TwoFactorAuthModuleOptionsWithoutProvider,
} from '@nathapp/nestjs-auth-2fa';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../auth-repository.module';
import { CurrentPasswordGuard } from './current-password.guard';
import { InstanceSecurityController } from './instance-security.controller';
import { InstanceSecurityRouteCommands } from './instance-security-route.commands';
import { InstanceSecurityService } from './instance-security.service';
import { KodaTwoFactorSettingProvider } from './koda-two-factor-setting.provider';
import { PrismaTotpReplayStore } from './prisma-totp-replay.store';
import { RecoveryCodeService } from './recovery-code.service';
import { TwoFactorCodeGuard } from './two-factor-code.guard';
import { TwoFactorStepUpGuard } from './two-factor-step-up.guard';
import { TwoFactorChallengeGuard } from './two-factor-challenge.guard';
import { PrismaTwoFactorChallengeStore } from './two-factor-challenge.store';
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
 *
 * two-factor core-guard US-002 moves `RecoveryCodeService` down to `TwoFactorStoreModule` — the library's
 * `recoveryCodes` registration injects it, and that factory sees only what its own `imports` export — and
 * registers it as the library's recovery store. `TwoFactorService` and `TwoFactorCodeGuard` still receive
 * it, as one of this module's imports' exports; this module neither declares nor re-exports it.
 *
 * US-004 adds the two library-shaped guards the code routes list. The library module provides its guards
 * nowhere, so `TwoFactorForceGuard` is a provider here — its four tokens come from the dynamic module
 * above, which exports them — and `TwoFactorCodeGuard` wraps it with recovery-code consumption. Both are
 * exported for the same reason the others are: the controller that applies them lives in `AuthModule`.
 *
 * US-005 adds the sign-in challenge the disable route deletes: `PrismaTwoFactorChallengeStore` (its writes) and
 * `TwoFactorChallengeGuard` (the claim a sign-in route makes before checking a code). They live here, not
 * in `AuthModule`, because they are two-factor data access like the rest; US-006 completes the sign-in
 * that reads them.
 *
 * US-007 adds the instance-wide security setting: its service, its gated controller and the approval
 * command behind the write. The controller lives here rather than in `AuthModule` because the setting is
 * two-factor policy, and `ApprovalEngineModule`/`AuthRepositoryModule` are the two things its route
 * commands need (`ApprovalRouteGate` with the command registry, and `ActorPrincipalLoader`) — the same
 * pair `UsersModule` and `SkillsModule` import for their gated controllers.
 */
@Module({
  imports: [
    TwoFactorStoreModule,
    AuthRepositoryModule,
    ApprovalEngineModule,
    TwoFactorAuthModule.registerAsync({
      imports: [TwoFactorStoreModule],
      inject: [PrismaTotpReplayStore, RecoveryCodeService],
      useFactory: (
        replayStore: PrismaTotpReplayStore,
        recoveryCodeService: RecoveryCodeService,
      ): TwoFactorAuthModuleOptionsWithoutProvider => ({
        enabled: true,
        type: TwoFactorType.TOTP,
        issuer: 'Koda',
        window: 1,
        replayProtection: true,
        replayStore,
        guardOptions: { from: 'body', field: '2fa' },
        // two-factor core-guard US-002: the library's force guard consumes a recovery code through this
        // registration. `recoveryCode` is the body field `TwoFactorCodeDto` names (and the one the guard
        // wrapping it reads until US-003 replaces it), and `isWellFormed` refuses anything that is not one of
        // the printed `XXXXX-XXXXX` codes before a database round trip.
        recoveryCodes: {
          store: recoveryCodeService,
          field: 'recoveryCode',
          isWellFormed: recoveryCodeIsWellFormed(),
        },
      }),
      twoFactorSettingProvider: { useExisting: KodaTwoFactorSettingProvider },
    }),
  ],
  controllers: [InstanceSecurityController],
  providers: [
    TwoFactorService, CurrentPasswordGuard, TwoFactorForceGuard, TwoFactorCodeGuard, TwoFactorStepUpGuard,
    PrismaTwoFactorChallengeStore, TwoFactorChallengeGuard, InstanceSecurityService, InstanceSecurityRouteCommands,
  ],
  exports: [
    TwoFactorAuthModule,
    TwoFactorService,
    CurrentPasswordGuard,
    TwoFactorForceGuard,
    TwoFactorCodeGuard,
    TwoFactorStepUpGuard,
    PrismaTwoFactorChallengeStore,
    TwoFactorChallengeGuard,
    InstanceSecurityService,
  ],
})
export class TwoFactorModule {}

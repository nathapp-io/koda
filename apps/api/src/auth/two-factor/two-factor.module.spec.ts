import { Test, TestingModule } from '@nestjs/testing';
import {
  OtpLibTwoFactorAuthProvider,
  TwoFactorForceGuard,
  TWO_FACTOR_AUTH_MODULE_OPTIONS,
  TWO_FACTOR_AUTH_PROVIDER,
  TWO_FACTOR_PROVIDERS_MAP,
  TwoFactorSettingProvider,
  TwoFactorType,
  type TwoFactorAuthModuleOptions,
  type TwoFactorRecoveryOptions,
} from '@nathapp/nestjs-auth-2fa';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { ITwoFactorConfig, TWO_FACTOR_CFG } from '../../config/two-factor.config';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import { InstanceMcpHostsController } from './instance-mcp-hosts.controller';
import { InstanceSecurityController } from './instance-security.controller';
import { InstanceSecurityRouteCommands, INSTANCE_SECURITY_ROUTE_VARIANTS } from './instance-security-route.commands';
import { InstanceSecurityService } from './instance-security.service';
import { TwoFactorModule } from './two-factor.module';
import { KodaTwoFactorSettingProvider } from './koda-two-factor-setting.provider';
import { PrismaTotpReplayStore } from './prisma-totp-replay.store';
import { PrismaTwoFactorRepository } from './prisma-two-factor.repository';
import { RecoveryCodeService } from './recovery-code.service';
import { TwoFactorStepUpGuard } from './two-factor-step-up.guard';
import { PrismaTwoFactorChallengeStore } from './two-factor-challenge.store';

/**
 * account-2fa US-001 — the DI contract of the 2FA registration, without a database.
 *
 * `bun run test` runs without Postgres, so the wiring the later stories and the sign-in path depend on
 * must be checked here (`.nax/rules/api-testing.md`): the library's provider tokens resolve, the options
 * the factory built are the ones the guards read, and the setting provider is koda's.
 *
 * US-007 makes the module import the approval engine (for the gated instance-security write), so the
 * application-wide stubs come from the shared `GlobalStubsModule` — the same harness `UsersModule`'s and
 * `SkillsModule`'s specs use for their gated controllers. Only `TWO_FACTOR_CFG` is overridden: these
 * assertions want the key a deployment sets.
 */

/** The 2FA key as a deployment sets it: 64 hex characters. */
const mockTwoFactorConfig: ITwoFactorConfig = { encryptionKey: '0123456789abcdef'.repeat(4) };

describe('TwoFactorModule', () => {
  let moduleRef: TestingModule;

  beforeEach(async () => {
    moduleRef = await Test.createTestingModule({ imports: [GlobalStubsModule, TwoFactorModule] })
      .overrideProvider(TWO_FACTOR_CFG)
      .useValue(mockTwoFactorConfig)
      .compile();
  });

  afterEach(async () => {
    await moduleRef?.close();
  });

  /** The recovery registration the factory built; a module that registered none fails here, not in a guard. */
  const recoveryOptions = (): TwoFactorRecoveryOptions => {
    const recovery = moduleRef.get<TwoFactorAuthModuleOptions>(TWO_FACTOR_AUTH_MODULE_OPTIONS).recoveryCodes;
    if (recovery === undefined) throw new Error('TwoFactorModule registered no recoveryCodes options');
    return recovery;
  };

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

  /**
   * US-001: the sign-in challenge store the guards claim through is the module's, exported so the
   * controllers in `AuthModule` can be wired against the very instance the routes use.
   */
  it('US-001 DI: resolves and exports the Prisma sign-in challenge store', () => {
    expect(moduleRef.get(PrismaTwoFactorChallengeStore, { strict: false }))
      .toBeInstanceOf(PrismaTwoFactorChallengeStore);

    const exported: unknown[] = Reflect.getMetadata('exports', TwoFactorModule) ?? [];
    expect(exported).toContain(PrismaTwoFactorChallengeStore);
  });

  it('AC-7: the replay store is the store module’s instance, not a copy', () => {
    const options = moduleRef.get<TwoFactorAuthModuleOptions>(TWO_FACTOR_AUTH_MODULE_OPTIONS);

    expect(options.replayStore).toBe(moduleRef.get(PrismaTotpReplayStore));
  });

  /**
   * two-factor-core-guard US-002 — the recovery codes are the library's recovery store now: the force guard
   * calls `recoveryCodes.store.consume(user, code)`, so the registered store has to be the account
   * service's very instance (not a second one two-factoring the same table differently), and the body field
   * it reads has to be the one koda's recovery-code DTO uses.
   */
  it('AC-7: registers the injected RecoveryCodeService as the recovery store', () => {
    expect(recoveryOptions().store).toBe(moduleRef.get(RecoveryCodeService, { strict: false }));
    expect(recoveryOptions().store).toBeInstanceOf(RecoveryCodeService);
  });

  it('AC-7: reads the recovery code from the recoveryCode body field', () => {
    expect(recoveryOptions().field).toBe('recoveryCode');
  });

  it('AC-8: the registered isWellFormed accepts a printed recovery code', () => {
    const isWellFormed = recoveryOptions().isWellFormed;

    expect(isWellFormed).toBeTypeOf('function');
    expect(isWellFormed?.('ABCDE-FGHIJ')).toBe(true);
  });

  it('AC-8: the registered isWellFormed refuses a code that is not one of ours', () => {
    expect(recoveryOptions().isWellFormed?.('abc')).toBe(false);
  });

  /**
   * The store moved to the leaf module, so this module neither declares nor exports it (Nest refuses to
   * export a provider a module does not have, and nothing outside imports it from here).
   */
  it('AC-9: exports no RecoveryCodeService', () => {
    const exported: unknown[] = Reflect.getMetadata('exports', TwoFactorModule) ?? [];

    expect(exported).not.toContain(RecoveryCodeService);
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

  /**
   * account-2fa US-004 — the library module provides no guards, so the two the code routes list are
   * `TwoFactorModule`'s. The force guard's four tokens come from the dynamic module above; a missing
   * provider would fail at request time, not at compile time, so the wiring is checked here (no database).
   */
  it('AC-4 DI: resolves the library TwoFactorForceGuard from the tokens the dynamic module exports', () => {
    const guard = moduleRef.get(TwoFactorForceGuard, { strict: false });

    expect(guard).toBeInstanceOf(TwoFactorForceGuard);
    // The instance the code guard delegates to is the same one, so the guard options are the module's.
    expect(guard).toBe(moduleRef.get(TwoFactorForceGuard));
  });

  it('AC-4 DI: resolves and exports TwoFactorStepUpGuard for the controller in AuthModule', () => {
    expect(moduleRef.get(TwoFactorStepUpGuard, { strict: false })).toBeInstanceOf(TwoFactorStepUpGuard);

    const exported: unknown[] = Reflect.getMetadata('exports', TwoFactorModule) ?? [];
    expect(exported).toContain(TwoFactorForceGuard);
    expect(exported).toContain(TwoFactorStepUpGuard);
  });

  /**
   * account-2fa US-007 — the instance security setting's wiring. The controller's dependencies are the
   * approval engine's, so a missing import would fail at request time rather than here; the registered
   * variant is what the controller names, and an unregistered one would only fail when a policy asks.
   */
  it('US-007 DI: resolves the instance security controller, its service and its registered command', async () => {
    await moduleRef.init();

    expect(moduleRef.get(InstanceSecurityController, { strict: false })).toBeInstanceOf(InstanceSecurityController);
    expect(moduleRef.get(InstanceSecurityService, { strict: false })).toBeInstanceOf(InstanceSecurityService);
    expect(moduleRef.get(InstanceSecurityRouteCommands, { strict: false })).toBeInstanceOf(InstanceSecurityRouteCommands);
    expect(
      moduleRef.get(ApprovalCommandRegistry).get('instance.security.update', INSTANCE_SECURITY_ROUTE_VARIANTS.update),
    ).toMatchObject({ key: 'instance.security.update' });

    const exported: unknown[] = Reflect.getMetadata('exports', TwoFactorModule) ?? [];
    expect(exported).toContain(InstanceSecurityService);
  });

  /**
   * thread-mcp US-002 — the allowlist's controller is registered beside the setting it shares a row
   * with, and its write is the second registered variant of the same key. A missing registration or
   * variant only fails when a policy asks, not at compile time, so it is checked here (no database).
   */
  it('US-002 DI: resolves the instance MCP hosts controller and its registered command variant', async () => {
    await moduleRef.init();

    expect(moduleRef.get(InstanceMcpHostsController, { strict: false })).toBeInstanceOf(InstanceMcpHostsController);
    expect(
      moduleRef.get(ApprovalCommandRegistry).get('instance.security.update', INSTANCE_SECURITY_ROUTE_VARIANTS.mcpHosts),
    ).toMatchObject({ key: 'instance.security.update', variant: 'rest:admin-security.mcp-hosts' });
  });
});

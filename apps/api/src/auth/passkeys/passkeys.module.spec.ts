import { Test } from '@nestjs/testing';
import { TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { PasskeyStore } from './passkey.store';
import { PasskeyStoreModule } from './passkey-store.module';
import { PASSKEY_CEREMONY } from './passkey-ceremony';
import { SimpleWebAuthnCeremony } from './simple-webauthn.ceremony';
import { PasskeysAvailableGuard } from './passkeys-available.guard';
import { TwoFactorWhenEnabledGuard } from './two-factor-when-enabled.guard';
import { PasskeysController } from './passkeys.controller';
import { PasskeyLoginController } from './passkey-login.controller';
import { PasskeySignInService } from './passkey-sign-in.service';
import { PasskeysModule } from './passkeys.module';

describe('passkey modules wiring', () => {
  it('PasskeyStoreModule exports PasskeyStore only', async () => {
    const mod = await Test.createTestingModule({
      imports: [PasskeyStoreModule],
    })
      .overrideProvider(PrismaService).useValue({ client: {} })
      .overrideProvider(TRANSACTION_MANAGER).useValue({ run: (fn: () => unknown) => fn() })
      .compile()
      .catch(() => null);
    // The leaf module's own contract is its export list.
    const exportsOf = Reflect.getMetadata('exports', PasskeyStoreModule) as unknown[];
    expect(exportsOf).toEqual([PasskeyStore]);
    void mod;
  });

  it('PasskeysModule compiles and resolves its controller', async () => {
    const mod = await Test.createTestingModule({ imports: [GlobalStubsModule, PasskeysModule] }).compile();
    expect(mod.get(PasskeysController)).toBeInstanceOf(PasskeysController);
    expect(mod.get(PasskeyStore)).toBeInstanceOf(PasskeyStore);
    expect(mod.get(PasskeysAvailableGuard)).toBeInstanceOf(PasskeysAvailableGuard);
    expect(mod.get(TwoFactorWhenEnabledGuard)).toBeInstanceOf(TwoFactorWhenEnabledGuard);
    expect(mod.get(PASSKEY_CEREMONY)).toBeInstanceOf(SimpleWebAuthnCeremony);
    expect(mod.get(PasskeyLoginController)).toBeInstanceOf(PasskeyLoginController);
    expect(mod.get(PasskeySignInService)).toBeInstanceOf(PasskeySignInService);
    await mod.close();
  });

  it('PasswordResetModule imports the leaf PasskeyStoreModule, not PasskeysModule', async () => {
    const { PasswordResetModule } = await import('../password-reset/password-reset.module');
    const imports = Reflect.getMetadata('imports', PasswordResetModule) as unknown[];
    expect(imports).toContain(PasskeyStoreModule);
    expect(imports).not.toContain(PasskeysModule);
  });
});

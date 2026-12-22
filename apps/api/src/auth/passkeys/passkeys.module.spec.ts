import { Test, type TestingModule } from '@nestjs/testing';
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
  it('PasskeyStoreModule exports PasskeyStore only', () => {
    const exportsOf = Reflect.getMetadata('exports', PasskeyStoreModule) as unknown[];
    expect(exportsOf).toEqual([PasskeyStore]);
  });

  describe('PasskeysModule', () => {
    let mod: TestingModule;
    beforeAll(async () => {
      mod = await Test.createTestingModule({ imports: [GlobalStubsModule, PasskeysModule] }).compile();
    });
    afterAll(async () => { await mod?.close(); });

    it('compiles and resolves its controllers and providers', () => {
      expect(mod.get(PasskeysController)).toBeInstanceOf(PasskeysController);
      expect(mod.get(PasskeyStore)).toBeInstanceOf(PasskeyStore);
      expect(mod.get(PasskeysAvailableGuard)).toBeInstanceOf(PasskeysAvailableGuard);
      expect(mod.get(TwoFactorWhenEnabledGuard)).toBeInstanceOf(TwoFactorWhenEnabledGuard);
      expect(mod.get(PASSKEY_CEREMONY)).toBeInstanceOf(SimpleWebAuthnCeremony);
      expect(mod.get(PasskeyLoginController)).toBeInstanceOf(PasskeyLoginController);
      expect(mod.get(PasskeySignInService)).toBeInstanceOf(PasskeySignInService);
    });
  });

  it('PasswordResetModule imports the leaf PasskeyStoreModule, not PasskeysModule', async () => {
    const { PasswordResetModule } = await import('../password-reset/password-reset.module');
    const imports = Reflect.getMetadata('imports', PasswordResetModule) as unknown[];
    expect(imports).toContain(PasskeyStoreModule);
    expect(imports).not.toContain(PasskeysModule);
  });
});

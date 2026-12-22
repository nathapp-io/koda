import { Module } from '@nestjs/common';
import { AuthRepositoryModule } from '../auth-repository.module';
import { TwoFactorModule } from '../two-factor/two-factor.module';
import { TwoFactorStoreModule } from '../two-factor/two-factor-store.module';
import { PasskeysAvailableGuard } from './passkeys-available.guard';
import { TwoFactorWhenEnabledGuard } from './two-factor-when-enabled.guard';
import { PasskeyStoreModule } from './passkey-store.module';
import { PASSKEY_CEREMONY } from './passkey-ceremony';
import { PasskeysController } from './passkeys.controller';
import { SimpleWebAuthnCeremony } from './simple-webauthn.ceremony';

@Module({
  imports: [PasskeyStoreModule, TwoFactorModule, TwoFactorStoreModule, AuthRepositoryModule],
  controllers: [PasskeysController],
  providers: [PasskeysAvailableGuard, TwoFactorWhenEnabledGuard, { provide: PASSKEY_CEREMONY, useClass: SimpleWebAuthnCeremony }],
  exports: [PASSKEY_CEREMONY],
})
export class PasskeysModule {}

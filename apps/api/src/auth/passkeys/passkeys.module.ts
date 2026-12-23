import { Module } from '@nestjs/common';
import { AuthModule } from '../auth.module';
import { AuthRepositoryModule } from '../auth-repository.module';
import { TwoFactorModule } from '../two-factor/two-factor.module';
import { TwoFactorStoreModule } from '../two-factor/two-factor-store.module';
import { PasskeysAvailableGuard } from './passkeys-available.guard';
import { TwoFactorWhenEnabledGuard } from './two-factor-when-enabled.guard';
import { PasskeyStoreModule } from './passkey-store.module';
import { AuthSessionsModule } from '../sessions/auth-sessions.module';
import { PasskeyRegistrationService } from './passkey-registration.service';
import { PASSKEY_CEREMONY } from './passkey-ceremony';
import { PasskeyLoginController } from './passkey-login.controller';
import { PasskeySignInService } from './passkey-sign-in.service';
import { PasskeyStepUpService } from './passkey-step-up.service';
import { PasskeysController } from './passkeys.controller';
import { SimpleWebAuthnCeremony } from './simple-webauthn.ceremony';

@Module({
  imports: [AuthModule, PasskeyStoreModule, TwoFactorModule, TwoFactorStoreModule, AuthRepositoryModule, AuthSessionsModule],
  controllers: [PasskeysController, PasskeyLoginController],
  providers: [PasskeyRegistrationService, PasskeySignInService, PasskeyStepUpService, PasskeysAvailableGuard, TwoFactorWhenEnabledGuard, { provide: PASSKEY_CEREMONY, useClass: SimpleWebAuthnCeremony }],
  exports: [PASSKEY_CEREMONY, PasskeySignInService, PasskeyStepUpService],
})
export class PasskeysModule {}

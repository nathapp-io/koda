import { Module } from '@nestjs/common';
import { PasskeyStoreModule } from './passkey-store.module';
import { PASSKEY_CEREMONY } from './passkey-ceremony';
import { PasskeysController } from './passkeys.controller';
import { SimpleWebAuthnCeremony } from './simple-webauthn.ceremony';

@Module({
  imports: [PasskeyStoreModule],
  controllers: [PasskeysController],
  providers: [{ provide: PASSKEY_CEREMONY, useClass: SimpleWebAuthnCeremony }],
  exports: [PASSKEY_CEREMONY],
})
export class PasskeysModule {}

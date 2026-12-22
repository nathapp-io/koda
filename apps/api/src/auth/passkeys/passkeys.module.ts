import { Module } from '@nestjs/common';
import { PasskeyStoreModule } from './passkey-store.module';
import { PasskeysController } from './passkeys.controller';

@Module({
  imports: [PasskeyStoreModule],
  controllers: [PasskeysController],
})
export class PasskeysModule {}

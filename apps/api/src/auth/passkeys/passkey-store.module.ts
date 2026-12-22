import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { PasskeyStore } from './passkey.store';
import { PrismaPasskeyRepository } from './prisma-passkey.repository';

/** Passkey data layer, a leaf module: imports `PrismaModule` only and exports the store only. */
@Module({
  imports: [PrismaModule],
  providers: [PrismaPasskeyRepository, PasskeyStore],
  exports: [PasskeyStore],
})
export class PasskeyStoreModule {}

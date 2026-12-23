import { TwoFactorModule } from '../auth/two-factor/two-factor.module';
import { AuthSessionsModule } from '../auth/sessions/auth-sessions.module';
import { ApprovalEngineModule } from '../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../auth/auth-repository.module';
import { PasskeyStoreModule } from '../auth/passkeys/passkey-store.module';
import { UserRouteCommands } from './user-route.commands';
import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { AdminUsersController } from './admin-users.controller';
import { UsersAdminService } from './users-admin.service';
import { PrismaUsersRepository } from './prisma-users.repository';

// CacheManager and TRANSACTION_MANAGER come from the global CacheModule / PrismaModule.forRoot.
@Module({
  imports: [ApprovalEngineModule, AuthRepositoryModule, PrismaModule, TwoFactorModule, AuthSessionsModule, PasskeyStoreModule],
  controllers: [AdminUsersController],
  providers: [UserRouteCommands, PrismaUsersRepository, UsersAdminService],
})
export class UsersModule {}

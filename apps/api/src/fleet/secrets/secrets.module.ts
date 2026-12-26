import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { IdentityProofModule } from '../../auth/identity-proof/identity-proof.module';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { FleetActivityModule } from '../activity/fleet-activity.module';
import { CiSyncCoreModule } from '../ci-sync/ci-sync-core.module';
import { FleetSecretStoresController } from './fleet-secret-stores.controller';
import { FleetSecretsController } from './fleet-secrets.controller';
import { PrismaSecretRepository } from './prisma-secret.repository';
import { ProjectSecretsController } from './project-secrets.controller';
import { SECRET_REPOSITORY } from './secret.domain';
import { SecretsCoreModule } from './secrets-core.module';
import { SecretsService } from './secrets.service';

/**
 * Secret management. `AuditRecorder` and the transaction manager are global providers. The repository is
 * private to each module that uses it, so it is provided here too; it holds no state. The store registry is
 * not: it comes from the core module, once.
 */
@Module({
  imports: [PrismaModule, SecretsCoreModule, IdentityProofModule, ProjectAccessModule, FleetActivityModule, CiSyncCoreModule],
  controllers: [FleetSecretsController, FleetSecretStoresController, ProjectSecretsController],
  providers: [
    PrismaSecretRepository,
    { provide: SECRET_REPOSITORY, useExisting: PrismaSecretRepository },
    SecretsService,
  ],
  exports: [SecretsService],
})
export class SecretsModule {}

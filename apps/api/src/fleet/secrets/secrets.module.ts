import { Module } from '@nestjs/common';
import { IdentityProofModule } from '../../auth/identity-proof/identity-proof.module';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { FleetActivityModule } from '../activity/fleet-activity.module';
import { FleetSecretStoresController } from './fleet-secret-stores.controller';
import { FleetSecretsController } from './fleet-secrets.controller';
import { ProjectSecretsController } from './project-secrets.controller';
import { SecretsCoreModule } from './secrets-core.module';
import { SecretsService } from './secrets.service';

/** Secret management. `AuditRecorder` and the transaction manager are global providers. */
@Module({
  imports: [SecretsCoreModule, IdentityProofModule, ProjectAccessModule, FleetActivityModule],
  controllers: [FleetSecretsController, FleetSecretStoresController, ProjectSecretsController],
  providers: [SecretsService],
  exports: [SecretsService],
})
export class SecretsModule {}

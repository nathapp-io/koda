import { Module } from '@nestjs/common';
import { FleetActivityModule } from '../activity/fleet-activity.module';
import { SecretsCoreModule } from './secrets-core.module';
import { SecretsService } from './secrets.service';

/** Secret management. `AuditRecorder` and the transaction manager are global providers. */
@Module({
  imports: [SecretsCoreModule, FleetActivityModule],
  providers: [SecretsService],
  exports: [SecretsService],
})
export class SecretsModule {}

import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { CiSyncFailureReader } from './ci-sync-failure.reader';
import { CiSyncTokenRefReader } from './ci-sync-token-ref.reader';
import { CI_TARGET_REPOSITORY } from './ci-target.domain';
import { CiTargetQueue } from './ci-target.queue';
import { PrismaCiTargetRepository } from './prisma-ci-target.repository';
import { SecretTargetsService } from './secret-targets.service';

/**
 * The CI target metadata, with no controller and no forge client. It exports services only, never the
 * repository token.
 */
@Module({
  imports: [PrismaModule],
  providers: [
    PrismaCiTargetRepository,
    { provide: CI_TARGET_REPOSITORY, useExisting: PrismaCiTargetRepository },
    CiSyncTokenRefReader,
    CiTargetQueue,
    SecretTargetsService,
    CiSyncFailureReader,
  ],
  exports: [CiSyncTokenRefReader, CiTargetQueue, SecretTargetsService, CiSyncFailureReader],
})
export class CiSyncCoreModule {}

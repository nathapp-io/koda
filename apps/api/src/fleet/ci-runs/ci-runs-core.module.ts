import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { CI_RUN_REPOSITORY } from './ci-run.domain';
import { PrismaCiRunRepository } from './prisma-ci-run.repository';

/**
 * The stored CI runs, with no forge client and no timer. It exports services only, never the repository
 * token: `CiRunsModule` provides the repository again for itself, as `CiSyncModule` does.
 */
@Module({
  imports: [PrismaModule],
  providers: [
    PrismaCiRunRepository,
    { provide: CI_RUN_REPOSITORY, useExisting: PrismaCiRunRepository },
  ],
  exports: [],
})
export class CiRunsCoreModule {}

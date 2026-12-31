import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { CI_RUN_REPOSITORY } from './ci-run.domain';
import { CiTimeoutReader } from './ci-timeout.reader';
import { PrismaCiRunRepository } from './prisma-ci-run.repository';

/**
 * The stored CI runs, with no forge client and no timer. It exports services only, never the repository
 * token: `CiRunsModule` provides the repository again for itself, as `CiSyncModule` does. US-006: the
 * dashboard's timeout read is the service it exports.
 */
@Module({
  imports: [PrismaModule],
  providers: [
    PrismaCiRunRepository,
    { provide: CI_RUN_REPOSITORY, useExisting: PrismaCiRunRepository },
    CiTimeoutReader,
  ],
  exports: [CiTimeoutReader],
})
export class CiRunsCoreModule {}

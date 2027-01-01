import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { PrismaReleaseWatchRepository } from './prisma-release-watch.repository';
import { RELEASE_WATCH_REPOSITORY } from './release-watch.domain';
import { ReleaseWatchReader } from './release-watch.reader';

/**
 * Stored observations only, without forge clients or timers. US-008: the dashboard's read of the
 * waiting work is the service it exports; the repository token stays private.
 */
@Module({
  imports: [PrismaModule],
  providers: [
    PrismaReleaseWatchRepository,
    { provide: RELEASE_WATCH_REPOSITORY, useExisting: PrismaReleaseWatchRepository },
    ReleaseWatchReader,
  ],
  exports: [ReleaseWatchReader],
})
export class ReleaseWatchCoreModule {}

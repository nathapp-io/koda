import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { PrismaReleaseWatchRepository } from './prisma-release-watch.repository';
import { RELEASE_WATCH_REPOSITORY } from './release-watch.domain';

/** Stored observations only, without forge clients or timers. Reader services will be exported here. */
@Module({
  imports: [PrismaModule],
  providers: [PrismaReleaseWatchRepository, { provide: RELEASE_WATCH_REPOSITORY, useExisting: PrismaReleaseWatchRepository }],
})
export class ReleaseWatchCoreModule {}

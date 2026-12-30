import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { HEARTBEAT_REPOSITORY } from './domain/heartbeat.domain';
import { HeartbeatReader } from './heartbeat.reader';
import { PrismaHeartbeatRepository } from './prisma-heartbeat.repository';

/**
 * US-001: the heartbeat rows. `PrismaHeartbeatRepository` stays private to the module behind
 * `HEARTBEAT_REPOSITORY`; only `HeartbeatReader` is exported, so other modules read the heartbeats
 * through it and never the repository.
 */
@Module({
  imports: [PrismaModule],
  providers: [
    PrismaHeartbeatRepository,
    { provide: HEARTBEAT_REPOSITORY, useExisting: PrismaHeartbeatRepository },
    HeartbeatReader,
  ],
  exports: [HeartbeatReader],
})
export class HeartbeatsModule {}

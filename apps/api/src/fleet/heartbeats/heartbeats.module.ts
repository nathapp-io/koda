import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../../auth/auth-repository.module';
import { HEARTBEAT_REPOSITORY } from './domain/heartbeat.domain';
import { HeartbeatPingController } from './heartbeat-ping.controller';
import { HeartbeatPingService } from './heartbeat-ping.service';
import { HeartbeatRouteCommands } from './heartbeat-route.commands';
import { HeartbeatReader } from './heartbeat.reader';
import { HeartbeatsController } from './heartbeats.controller';
import { HeartbeatsService } from './heartbeats.service';
import { PrismaHeartbeatRepository } from './prisma-heartbeat.repository';

/**
 * US-001: the heartbeat rows. `PrismaHeartbeatRepository` stays private to the module behind
 * `HEARTBEAT_REPOSITORY`; only `HeartbeatReader` is exported, so other modules read the heartbeats
 * through it and never the repository.
 *
 * US-002: the anonymous ping route (`POST /heartbeats/ping`) and the service that stores its ping.
 *
 * US-003: the admin routes and their service. The four writes are approval-gated, so the module
 * imports the approval engine and the actor loader its route commands need, like the operator and
 * runner routes do.
 */
@Module({
  imports: [PrismaModule, ApprovalEngineModule, AuthRepositoryModule],
  controllers: [HeartbeatPingController, HeartbeatsController],
  providers: [
    PrismaHeartbeatRepository,
    { provide: HEARTBEAT_REPOSITORY, useExisting: PrismaHeartbeatRepository },
    HeartbeatReader,
    HeartbeatPingService,
    HeartbeatRouteCommands,
    HeartbeatsService,
  ],
  exports: [HeartbeatReader],
})
export class HeartbeatsModule {}

import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../../auth/auth-repository.module';
import { OutboundGuardModule } from '../../webhook/outbound/outbound-guard.module';
import { FLEET_ENVIRONMENT_REPOSITORY } from './domain/fleet-environment.domain';
import { FleetEnvironmentRouteCommands } from './fleet-environment-route.commands';
import { FleetEnvironmentsController } from './fleet-environments.controller';
import { FleetEnvironmentsService } from './fleet-environments.service';
import { PrismaFleetEnvironmentRepository } from './prisma-fleet-environment.repository';

/**
 * Operator release watch (US-004): the environments of the watched repositories.
 * `PrismaFleetEnvironmentRepository` stays private to the module behind `FLEET_ENVIRONMENT_REPOSITORY`;
 * the service is the module's only public face.
 *
 * The three writes are approval-gated, so the module imports the approval engine and the actor
 * loader its route commands need, like the heartbeat and operator routes do. The address of an
 * environment is checked with the outbound guard of the webhooks, which `OutboundGuardModule`
 * provides.
 */
@Module({
  imports: [PrismaModule, ApprovalEngineModule, AuthRepositoryModule, OutboundGuardModule],
  controllers: [FleetEnvironmentsController],
  providers: [
    PrismaFleetEnvironmentRepository,
    { provide: FLEET_ENVIRONMENT_REPOSITORY, useExisting: PrismaFleetEnvironmentRepository },
    FleetEnvironmentRouteCommands,
    FleetEnvironmentsService,
  ],
  exports: [FleetEnvironmentsService],
})
export class FleetEnvironmentsModule {}

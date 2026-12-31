import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../../auth/auth-repository.module';
import { CiRunsModule } from '../ci-runs/ci-runs.module';
import { DashboardModule } from '../dashboard/dashboard.module';
import { FleetJobsModule } from '../jobs/fleet-jobs.module';
import { RunnersModule } from '../runners/runners.module';
import { OPERATOR_ACTION_REPOSITORY } from './domain/operator-action.domain';
import { OPERATOR_REPOSITORY } from './domain/operator.domain';
import { FleetOperatorController } from './fleet-operator.controller';
import { OperatorActions } from './operator-actions';
import { OperatorRouteCommands } from './operator-route.commands';
import { OperatorService } from './operator.service';
import { OperatorRetentionProcessor } from './operator-retention.processor';
import { OperatorTicker } from './operator.ticker';
import { PrismaOperatorActionRepository } from './prisma-operator-action.repository';
import { PrismaOperatorRepository } from './prisma-operator.repository';

/**
 * US-003: the operator's checks and findings. `PrismaOperatorRepository` stays private to the module,
 * behind `OPERATOR_REPOSITORY`; the ticker is what the app resolves. `DashboardModule` gives the run
 * `FleetDashboardService.attentionCheck` — the same rules the fleet overview's attention list uses.
 * US-004: `OperatorService` and `FleetOperatorController` are the module's reads.
 * US-005: the check switch is a gated write, so the module imports the approval engine and the actor
 * loader its route command needs, like the runner routes do.
 * operator-actions US-003: `PrismaOperatorActionRepository` stays private too, behind
 * `OPERATOR_ACTION_REPOSITORY`.
 * operator-actions US-005: `FleetJobsModule` gives `OperatorActions` `FleetJobsService.cancelForOperator`
 * and the job repository its settle reads — the operator stops a job through the jobs module, never
 * through its repository directly.
 * operator-actions US-009: `RunnersModule` gives `OperatorActions` the runner's restart request — the
 * operator restarts a runner through the runners module, which owns the runner row and its lock.
 * operator-ci-rerun US-008: `CiRunsModule` gives `OperatorActions` `CiRerunService` — the operator reruns a
 * timed-out CI run through the CI runs module, which owns the stored row and the GitHub call that claims it.
 */
@Module({
  imports: [
    PrismaModule, DashboardModule, ApprovalEngineModule, AuthRepositoryModule, FleetJobsModule, RunnersModule,
    CiRunsModule,
  ],
  controllers: [FleetOperatorController],
  providers: [
    PrismaOperatorRepository,
    { provide: OPERATOR_REPOSITORY, useExisting: PrismaOperatorRepository },
    PrismaOperatorActionRepository,
    { provide: OPERATOR_ACTION_REPOSITORY, useExisting: PrismaOperatorActionRepository },
    OperatorRouteCommands,
    OperatorService,
    OperatorActions,
    OperatorTicker,
    OperatorRetentionProcessor,
  ],
  exports: [OperatorTicker, OperatorService],
})
export class OperatorModule {}

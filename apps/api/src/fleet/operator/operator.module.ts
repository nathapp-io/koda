import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { DashboardModule } from '../dashboard/dashboard.module';
import { OPERATOR_REPOSITORY } from './domain/operator.domain';
import { OperatorTicker } from './operator.ticker';
import { PrismaOperatorRepository } from './prisma-operator.repository';

/**
 * US-003: the operator's checks and findings. `PrismaOperatorRepository` stays private to the module,
 * behind `OPERATOR_REPOSITORY`; the ticker is what the app resolves. `DashboardModule` gives the run
 * `FleetDashboardService.attentionCheck` — the same rules the fleet overview's attention list uses.
 */
@Module({
  imports: [PrismaModule, DashboardModule],
  providers: [
    PrismaOperatorRepository,
    { provide: OPERATOR_REPOSITORY, useExisting: PrismaOperatorRepository },
    OperatorTicker,
  ],
  exports: [OperatorTicker],
})
export class OperatorModule {}

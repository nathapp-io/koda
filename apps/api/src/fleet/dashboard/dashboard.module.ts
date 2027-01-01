import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { BudgetStoreModule } from '../budgets/budget-store.module';
import { CiRunsCoreModule } from '../ci-runs/ci-runs-core.module';
import { CiSyncCoreModule } from '../ci-sync/ci-sync-core.module';
import { HeartbeatsModule } from '../heartbeats/heartbeats.module';
import { ProviderCredentialsModule } from '../provider-credentials/provider-credentials.module';
import { ReleaseWatchCoreModule } from '../release-watch/release-watch-core.module';
import { SecretsCoreModule } from '../secrets/secrets-core.module';
import { CredentialBoardService } from './credential-board.service';
import { FleetDashboardService } from './dashboard.service';
import { DASHBOARD_REPOSITORY } from './domain/dashboard.domain';
import { FleetCredentialBoardController } from './fleet-credential-board.controller';
import { FleetDashboardController } from './fleet-dashboard.controller';
import { ModelProvidersService } from './model-providers.service';
import { PrismaDashboardRepository } from './prisma-dashboard.repository';
import { ProjectFleetDashboardController } from './project-fleet-dashboard.controller';
import { ProjectModelProvidersController } from './project-model-providers.controller';

/**
 * Fleet S2b (c) dashboard (spec docs/superpowers/specs/2026-10-05-fleet-s2b-c-dashboard-design.md).
 * `ProviderCredentialsModule` is imported for the credential board's `kodaKeys` (C10 US-007): the
 * board reads the vault's public service, never its repository.
 * `SecretsCoreModule` gives the dry-run the job-variable question placement asks.
 * `CiSyncCoreModule` gives the failed CI copies, read without a forge client.
 * `CiRunsCoreModule` gives the CI runs that ran out of time (US-006), read without a forge client.
 * `HeartbeatsModule` gives the heartbeat read of the global scope (US-004), through `HeartbeatReader`.
 * `ReleaseWatchCoreModule` gives the waiting work of the watched repositories (US-008), read without a forge client.
 */
@Module({
  imports: [
    PrismaModule, ProjectAccessModule, BudgetStoreModule, ProviderCredentialsModule, SecretsCoreModule, CiSyncCoreModule,
    CiRunsCoreModule, HeartbeatsModule, ReleaseWatchCoreModule,
  ],
  controllers: [ProjectFleetDashboardController, FleetDashboardController, FleetCredentialBoardController, ProjectModelProvidersController],
  providers: [
    PrismaDashboardRepository, { provide: DASHBOARD_REPOSITORY, useExisting: PrismaDashboardRepository }, FleetDashboardService,
    CredentialBoardService, ModelProvidersService,
  ],
  // US-003: the operator's run checks the same attention rules the overview shows.
  exports: [FleetDashboardService],
})
export class DashboardModule {}

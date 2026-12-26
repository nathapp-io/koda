import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../../auth/auth-repository.module';
import { FleetRepoRouteCommands } from './fleet-repo-route.commands';
import { CiSyncCoreModule } from '../ci-sync/ci-sync-core.module';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { VcsModule } from '../../vcs/vcs.module';
import { FleetActivityModule } from '../activity/fleet-activity.module';
import { GitBrokerModule } from '../git-broker/git-broker.module';
import { SecretsCoreModule } from '../secrets/secrets-core.module';
import { FleetReposController } from './fleet-repos.controller';
import { FleetAvailableReposController } from './fleet-available-repos.controller';
import { FleetReviewSettingsController } from './fleet-review-settings.controller';
import { ProjectFleetReposController } from './project-fleet-repos.controller';
import { FleetAvailableReposService } from './fleet-available-repos.service';
import { FleetReposService } from './fleet-repos.service';
import { FleetReviewSettingsService } from './fleet-review-settings.service';
import { PrismaFleetRepoRepository } from './prisma-fleet-repo.repository';
import { PrismaFleetReviewSettingRepository } from './prisma-fleet-review-setting.repository';
import { FLEET_REPO_REPOSITORY } from './domain/fleet-repo.domain';
import { FLEET_REVIEW_SETTING_REPOSITORY } from './domain/fleet-review-setting.domain';

@Module({
  imports: [ApprovalEngineModule, AuthRepositoryModule, PrismaModule, ProjectAccessModule, VcsModule, FleetActivityModule, GitBrokerModule, SecretsCoreModule, CiSyncCoreModule],
  controllers: [FleetReposController, ProjectFleetReposController, FleetReviewSettingsController, FleetAvailableReposController],
  providers: [
    FleetRepoRouteCommands, PrismaFleetRepoRepository, { provide: FLEET_REPO_REPOSITORY, useExisting: PrismaFleetRepoRepository }, FleetReposService,
    // US-002: the available-repos listing. It is a read of the forge plus the registered marks, so it
    // needs no export: only its own route consumes it.
    FleetAvailableReposService,
    // US-002: the instance review timing. The repository stays module-private; the service is exported,
    // so FleetReviewsModule reads the value the pass falls back to without a cycle.
    PrismaFleetReviewSettingRepository,
    { provide: FLEET_REVIEW_SETTING_REPOSITORY, useExisting: PrismaFleetReviewSettingRepository },
    FleetReviewSettingsService,
  ],
  exports: [FLEET_REPO_REPOSITORY, FleetReposService, FleetReviewSettingsService],
})
export class FleetReposModule {}

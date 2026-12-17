import { Module } from '@nestjs/common';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../../auth/auth-repository.module';
import { RepoConfigRouteCommands } from './repo-config-route.commands';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { FleetActivityModule } from '../activity/fleet-activity.module';
import { FleetJobsModule } from '../jobs/fleet-jobs.module';
import { SyncModule } from '../sync/sync.module';
import { ConfigEditStoreModule } from './config-edit-store.module';
import { ConfigJobsService } from './config-jobs.service';
import { FleetConfigTestHooksController } from './fleet-config-test-hooks.controller';
import { ProjectJobConfigEditController } from './project-job-config-edit.controller';
import { ProjectRepoConfigController } from './project-repo-config.controller';
import { RepoFilesModule } from './repo-files.module';
import { RunnerConfigEditController } from './runner-config-edit.controller';
export { selectRepoFilesReader } from './repo-files.module';

/** Fleet S3 (spec docs/superpowers/specs/2026-10-07-fleet-s3-repo-config-and-credential-board-design.md). */
@Module({
  imports: [ApprovalEngineModule, AuthRepositoryModule, PrismaModule, ProjectAccessModule, FleetActivityModule, FleetJobsModule, RepoFilesModule, SyncModule, ConfigEditStoreModule],
  controllers: [ProjectRepoConfigController, ProjectJobConfigEditController, RunnerConfigEditController, FleetConfigTestHooksController],
  providers: [
    RepoConfigRouteCommands,
    ConfigJobsService,
  ],
})
export class RepoConfigModule {}

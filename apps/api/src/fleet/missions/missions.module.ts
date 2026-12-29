import { Module, type OnModuleInit } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import { ApprovalEngineModule } from '../../approvals/approval-engine.module';
import { AuditLogModule } from '../../audit/audit-log.module';
import { AuthRepositoryModule } from '../../auth/auth-repository.module';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { FleetActivityModule } from '../activity/fleet-activity.module';
import { GitBrokerModule } from '../git-broker/git-broker.module';
import { FleetJobsModule } from '../jobs/fleet-jobs.module';
import { FleetReposModule } from '../repos/fleet-repos.module';
import { ThreadsModule } from '../threads/threads.module';
import { OutboxModule } from '../../outbox/outbox.module';
import { MissionNoticeStoreModule } from '../../notifications/fleet/mission-notice-store.module';
import { MISSION_REPOSITORY } from './domain/mission.domain';
import { MissionAdvanceService } from './mission-advance.service';
import { MissionBranchService } from './mission-branch.service';
import { MissionChangesService } from './mission-changes.service';
import { MissionCheckpointCommentSubscriber } from './mission-checkpoint-comment.subscriber';
import { MissionCheckpointService } from './mission-checkpoint.service';
import { MissionExtendCommand } from './mission-extend.command';
import { MissionMergeService } from './mission-merge.service';
import { MissionNotices } from './mission-notices';
import { MissionTicker } from './mission.ticker';
import { MissionPlanReader } from './mission-plan.reader';
import { MissionRouteCommands } from './mission-route.commands';
import { MissionStartCommand } from './mission-start.command';
import { MissionsService } from './missions.service';
import { PrismaMissionRepository } from './prisma-mission.repository';
import { ProjectMissionsController } from './project-missions.controller';

/** Missions (spec docs/superpowers/specs/2026-12-27-missions-design.md). `MissionTicker` advances them. */
@Module({
  imports: [ApprovalEngineModule, AuditLogModule, AuthRepositoryModule, FleetActivityModule, FleetJobsModule, FleetReposModule, GitBrokerModule, MissionNoticeStoreModule, OutboxModule, PrismaModule, ProjectAccessModule, ThreadsModule],
  controllers: [ProjectMissionsController],
  providers: [
    PrismaMissionRepository,
    { provide: MISSION_REPOSITORY, useExisting: PrismaMissionRepository },
    MissionPlanReader,
    MissionBranchService,
    MissionStartCommand,
    MissionExtendCommand,
    MissionChangesService,
    MissionRouteCommands,
    MissionsService,
    MissionAdvanceService,
    MissionCheckpointService,
    MissionCheckpointCommentSubscriber,
    MissionMergeService,
    MissionNotices,
    MissionTicker,
  ],
  exports: [MISSION_REPOSITORY, MissionsService],
})
export class MissionsModule implements OnModuleInit {
  constructor(
    private readonly registry: ApprovalCommandRegistry,
    private readonly start: MissionStartCommand,
    private readonly extend: MissionExtendCommand,
  ) {}

  onModuleInit(): void {
    if (!this.registry.get(this.start.key)) this.registry.register(this.start);
    if (!this.registry.get(this.extend.key)) this.registry.register(this.extend);
  }
}

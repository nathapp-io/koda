import { Module } from '@nestjs/common';
import { FleetRulingsModule } from './rulings/fleet-rulings.module';
import { ArtifactsModule } from './artifacts/artifacts.module';
import { ApprovalsModule } from './approvals/approvals.module';
import { FleetActivityModule } from './activity/fleet-activity.module';
import { BudgetsModule } from './budgets/budgets.module';
import { FleetReposModule } from './repos/fleet-repos.module';
import { FleetReviewsModule } from './reviews/fleet-reviews.module';
import { FleetJobsModule } from './jobs/fleet-jobs.module';
import { RepoConfigModule } from './repo-config/repo-config.module';
import { RunnersModule } from './runners/runners.module';
import { SchedulesModule } from './schedules/schedules.module';
import { FleetTicketsModule } from './tickets/fleet-tickets.module';
import { FleetPrStateModule } from './tickets/fleet-pr-state.module';
import { SyncModule } from './sync/sync.module';
import { LogsModule } from './logs/logs.module';
import { IngestModule } from './ingest/ingest.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { ThreadsModule } from './threads/threads.module';
import { MocksModule } from './mocks/mocks.module';
import { ThreadIngestModule } from './threads/ingest/thread-ingest.module';
import { AssistantModule } from './assistant/assistant.module';
import { KnowledgeModule } from './knowledge/knowledge.module';
import { ProviderCredentialsModule } from './provider-credentials/provider-credentials.module';
import { FlowsModule } from './flows/flows.module';
import { SecretsModule } from './secrets/secrets.module';
import { MissionsModule } from './missions/missions.module';
import { OperatorModule } from './operator/operator.module';
import { CiRunsModule } from './ci-runs/ci-runs.module';
import { ReleaseWatchModule } from './release-watch/release-watch.module';
import { HeartbeatsModule } from './heartbeats/heartbeats.module';
import { FleetEnvironmentsModule } from './environments/fleet-environments.module';

/** Fleet S1 (spec docs/superpowers/specs/2026-09-29-fleet-s1-dispatch-design.md). */
@Module({
  imports: [FleetRulingsModule, FleetActivityModule, BudgetsModule, ApprovalsModule, SchedulesModule, FleetReposModule, FleetReviewsModule, FleetJobsModule, RepoConfigModule, FleetTicketsModule, FleetPrStateModule, RunnersModule, SyncModule, ArtifactsModule, LogsModule, IngestModule, AnalyticsModule, DashboardModule, ThreadsModule, MocksModule, ThreadIngestModule, AssistantModule, KnowledgeModule, ProviderCredentialsModule, FlowsModule, SecretsModule, MissionsModule, OperatorModule, CiRunsModule, ReleaseWatchModule, HeartbeatsModule, FleetEnvironmentsModule],
})
export class FleetModule {}

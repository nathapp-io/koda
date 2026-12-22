import { Module } from '@nestjs/common';
import { VcsModule } from '../../vcs/vcs.module';
import { GitBrokerModule } from '../git-broker/git-broker.module';
import { ThreadStoreModule } from '../threads/thread-store.module';
import { FleetJobsModule } from '../jobs/fleet-jobs.module';
import { FleetTicketsModule } from './fleet-tickets.module';
import { FleetPrStateRefresher } from './fleet-pr-state.refresher';

/**
 * worktree-cleanup US-002: the fleet PR-state refresher needs both ticket storage (`PrismaFleetTicketsRepository`
 * from FleetTicketsModule) and thread worktree storage (`CHAT_THREAD_REPOSITORY` from ThreadStoreModule). Providing
 * it here keeps those two modules from importing each other: FleetTicketsModule stays below FleetJobsModule, and
 * ThreadStoreModule (which imports FleetJobsModule) is only imported beside it.
 *
 * attention-resolved-failures US-004: the refresher's third phase reads job PRs through `FLEET_JOB_REPOSITORY`,
 * which `FleetJobsModule` exports — imported here, as `PrAttributionService` already does, never through a
 * repository class.
 *
 * The refresh interval's merge hook emits `KNOWLEDGE_REPO_MERGED` on the global `EventEmitter2`, so this module
 * never imports `KnowledgeModule` either.
 */
@Module({
  imports: [FleetTicketsModule, FleetJobsModule, VcsModule, GitBrokerModule, ThreadStoreModule],
  providers: [FleetPrStateRefresher],
  exports: [FleetPrStateRefresher],
})
export class FleetPrStateModule {}

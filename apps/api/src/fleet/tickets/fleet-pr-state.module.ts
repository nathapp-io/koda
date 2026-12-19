import { Module } from '@nestjs/common';
import { VcsModule } from '../../vcs/vcs.module';
import { GitBrokerModule } from '../git-broker/git-broker.module';
import { ThreadStoreModule } from '../threads/thread-store.module';
import { FleetTicketsModule } from './fleet-tickets.module';
import { FleetPrStateRefresher } from './fleet-pr-state.refresher';

/**
 * worktree-cleanup US-002: the fleet PR-state refresher needs both ticket storage (`PrismaFleetTicketsRepository`
 * from FleetTicketsModule) and thread worktree storage (`CHAT_THREAD_REPOSITORY` from ThreadStoreModule). Providing
 * it here keeps those two modules from importing each other: FleetTicketsModule stays below FleetJobsModule, and
 * ThreadStoreModule (which imports FleetJobsModule) is only imported beside it.
 *
 * The refresh interval's merge hook emits `KNOWLEDGE_REPO_MERGED` on the global `EventEmitter2`, so this module
 * never imports `KnowledgeModule` either.
 */
@Module({
  imports: [FleetTicketsModule, VcsModule, GitBrokerModule, ThreadStoreModule],
  providers: [FleetPrStateRefresher],
  exports: [FleetPrStateRefresher],
})
export class FleetPrStateModule {}

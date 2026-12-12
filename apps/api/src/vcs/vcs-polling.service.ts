import { SystemWriter } from '../permissions/system-writer.decorator';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import type { VcsConnectionWithProjectDomain } from './domain/vcs.domain';
import { RepoCheckException } from '../fleet/git-broker/repo-check.exception';
import { VcsSyncService } from './vcs-sync.service';
import { VcsPrSyncService } from './vcs-pr-sync.service';
import { VcsCredentialResolver } from './vcs-credential.resolver';
import { IVcsRepository, VCS_REPOSITORY } from './domain/vcs.repository';
import { runAsSystemWriter } from '../action-context/action-context';
import { bookkeeping } from '../action-context/audit-coverage';
import { ISSUES_PER_PAGE, MAX_ISSUE_PAGES } from './providers/pagination';
import type { IssueFetchResult } from './types';

/**
 * US-004: a repo check answers the one reason it was refused with (`app_not_installed`,
 * `gitlab_credentials_missing`, ...), while its `message` is the generic wrapper text. The sync log
 * carries the reason, so an operator reading it learns what to fix.
 */
const messageOf = (error: unknown): string => {
  if (error instanceof RepoCheckException) return error.reason;
  return error instanceof Error ? error.message : 'Unknown error';
};

/** Sync-log warning for a fetch that hit MAX_ISSUE_PAGES. */
function cappedWarning(cursor: Date | null): string {
  const from = cursor ? cursor.toISOString() : 'the previous cursor';
  return `Issue fetch capped at ${MAX_ISSUE_PAGES} pages of ${ISSUES_PER_PAGE}; the next poll resumes from ${from}`;
}

/**
 * Polling service for syncing issues on a schedule
 */
@Injectable()
@SystemWriter('system.vcs.poll-issues')
export class VcsPollingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VcsPollingService.name);
  private readonly scheduledConnectionIds = new Set<string>();
  /**
   * Review P2 remainder (US-003): connections whose poll has not settled. A tick that fires while the
   * previous poll of the same connection still runs returns at once, so an overlapping interval (or a
   * slow provider) cannot import the same issues twice. Entries leave the map in `finally`.
   */
  private readonly inFlight = new Map<string, { cancelled: boolean }>();

  constructor(
    @Inject(VCS_REPOSITORY) private readonly vcsRepo: IVcsRepository,
    private readonly schedulerRegistry: SchedulerRegistry,
    private readonly syncService: VcsSyncService,
    private readonly prSyncService: VcsPrSyncService,
    private readonly credentials: VcsCredentialResolver,
  ) {}

  async onModuleInit() {
    // Initialize polling for all active connections with polling mode
    await this.initializePolling();
  }

  async onModuleDestroy(): Promise<void> {
    for (const connectionId of this.scheduledConnectionIds) {
      this.unschedulePolling(connectionId);
    }
  }

  /**
   * Initialize polling intervals for all polling connections
   */
  private async initializePolling(): Promise<void> {
    const connections = await this.vcsRepo.findPollingConnections();

    // Filter again in code for resilience (ensures only polling and active connections)
    const pollingConnections = connections.filter(
      (conn) => conn.syncMode === 'polling' && conn.isActive === true,
    );

    for (const connection of pollingConnections) {
      this.schedulePolling(connection);
    }
  }

  /**
   * Schedule polling for a specific connection
   */
  schedulePolling(connection: VcsConnectionWithProjectDomain): void {
    const scheduleName = `vcs-polling-${connection.id}`;

    // Remove existing interval if it exists
    try {
      this.schedulerRegistry.deleteInterval(scheduleName);
    } catch {
      // Interval doesn't exist yet, that's fine
    }

    // M10: each tick re-reads the connection, so it polls with the current token,
    // cursor and mode, and stops once the connection is gone.
    const interval = setInterval(() => {
      void this.tick(connection.id);
    }, connection.pollingIntervalMs);

    this.schedulerRegistry.addInterval(scheduleName, interval);
    this.scheduledConnectionIds.add(connection.id);
    this.logger.debug(`Scheduled polling for connection ${connection.id} every ${connection.pollingIntervalMs}ms`);
  }

  unschedulePolling(connectionId: string): void {
    // Clearing the interval alone leaves an already awaited fetch running. Retire that
    // poll as well; its token is removed in finally, not kept in a cancellation cache.
    const active = this.inFlight.get(connectionId);
    if (active) active.cancelled = true;
    const scheduleName = `vcs-polling-${connectionId}`;
    try {
      this.schedulerRegistry.deleteInterval(scheduleName);
    } catch {
      // Nothing to remove.
    }
    this.scheduledConnectionIds.delete(connectionId);
  }

  async refreshConnectionSchedule(connectionId: string): Promise<void> {
    this.unschedulePolling(connectionId);

    const connection = await this.vcsRepo.findVcsConnectionById(connectionId);

    if (!connection || connection.syncMode !== 'polling' || !connection.isActive) {
      return;
    }

    this.schedulePolling(connection);
  }

  /**
   * One polling tick. Never rejects: an interval callback has no caller to catch it. Permissions P2 US-005:
   * the interval callback is the background entry, so the tick runs as `vcs`.
   */
  private tick(connectionId: string): Promise<void> {
    return runAsSystemWriter(this, () => this.pollConnection(connectionId));
  }

  private async pollConnection(connectionId: string): Promise<void> {
    // Review P2 remainder (US-003): one poll per connection at a time. A tick that finds the connection
    // already in flight returns without polling (and without touching its schedule); the entry is removed
    // in `finally`, so a failed poll never blocks the connection's next tick.
    if (this.inFlight.has(connectionId)) return;
    const active = { cancelled: false };
    this.inFlight.set(connectionId, active);
    try {
      const connection = await this.vcsRepo.findVcsConnectionById(connectionId);
      if (!connection || !connection.isActive || connection.syncMode !== 'polling') {
        this.unschedulePolling(connectionId);
        return;
      }
      if (!active.cancelled) await this.poll(connection, active);
    } catch (error) {
      this.logger.error(`Polling tick failed for connection ${connectionId}: ${messageOf(error)}`);
    } finally {
      this.inFlight.delete(connectionId);
    }
  }

  /**
   * Poll a single connection for new issues
   */
  private async poll(connection: VcsConnectionWithProjectDomain, active: { cancelled: boolean }): Promise<void> {
    const startTime = new Date();

    // Review f-39881de6: the issue fetch and the PR status refresh are independent. A rejected fetch (an
    // unusable continuation, an unreachable forge) leaves the cursor alone and is logged, but the refresh
    // still runs: a merge request's status does not depend on issue pagination. An import that fails
    // mid-batch keeps AC-33 and still skips the refresh for that tick.
    let fetched: IssueFetchResult;
    try {
      // US-004: the credential — and the encryption key it may need — is the resolver's business. A record
      // it cannot serve refuses with its own reason, which the sync log carries.
      const provider = await this.credentials.providerFor(connection, 'read');

      // Fetch issues since last sync
      fetched = await provider.fetchIssues(connection.lastSyncedAt ?? undefined);
    } catch (error) {
      await this.recordPollFailure(connection, startTime, error, active);
      await this.refreshPrStatuses(connection, active, startTime);
      return;
    }
    if (active.cancelled) return;

    try {
      // Filter by allowed authors
      const filteredIssues = this.syncService.filterByAllowedAuthors(
        fetched.issues,
        connection.allowedAuthors,
      );

      // Sync each issue
      let issuesSynced = 0;
      let issuesSkipped = 0;

      // B3: the repository identity this poll imports under, read once for the whole pass rather than
      // once per issue.
      const identity = await this.syncService.importIdentity(connection.project.id, connection);

      for (const issue of filteredIssues) {
        if (active.cancelled) return;
        const result = await this.syncService.syncIssue(
          connection.project, issue, 'polling', connection, 'system.vcs.poll-issues', undefined, identity,
        );
        if (result.action === 'created') {
          issuesSynced++;
        } else {
          issuesSkipped++;
        }
      }

      if (active.cancelled) return;

      // M10: resume from the newest issue update seen, not from "now", so a capped
      // poll picks up where it stopped. Nothing seen keeps the old cursor.
      if (fetched.cursor) {
        await bookkeeping('vcs.poll-log', () => this.vcsRepo.updateVcsConnectionLastSynced(connection.id, fetched.cursor));
      }

      if (active.cancelled) return;
      // Write sync log
      await bookkeeping('vcs.poll-log', () => this.vcsRepo.createVcsSyncLog({
        vcsConnectionId: connection.id,
        syncType: 'polling',
        issuesSynced,
        issuesSkipped,
        ...(fetched.capped ? { errorMessage: cappedWarning(fetched.cursor) } : {}),
        startedAt: startTime,
        completedAt: new Date(),
      }));

      this.logger.debug(
        `Polling complete for connection ${connection.id}: synced=${issuesSynced}, skipped=${issuesSkipped}`,
      );
    } catch (error) {
      await this.recordPollFailure(connection, startTime, error, active);
      return;
    }

    await this.refreshPrStatuses(connection, active, startTime);
  }

  /** Sync PR statuses after issue sync completes. Independent of the issue phase; never throws. */
  private async refreshPrStatuses(
    connection: VcsConnectionWithProjectDomain,
    active: { cancelled: boolean },
    startTime: Date,
  ): Promise<void> {
    if (active.cancelled) return;
    try {
      const prResult = await this.prSyncService.syncPrStatus(
        connection.project,
        connection,
        'system.vcs.poll-issues',
      );
      this.logger.debug(
        `PR sync complete for connection ${connection.id}: updated=${prResult.updated}, skipped=${prResult.skipped}`,
      );
    } catch (error) {
      await this.recordPollFailure(connection, startTime, error, active);
    }
  }

  /**
   * Log a failed phase and write its error sync log. VCS LOW: the error-path log write is guarded too;
   * an interval callback that rejects is an unhandled rejection. lastSyncedAt is not moved, so the next
   * tick retries from the same cursor.
   */
  private async recordPollFailure(
    connection: VcsConnectionWithProjectDomain,
    startTime: Date,
    error: unknown,
    active: { cancelled: boolean },
  ): Promise<void> {
    if (active.cancelled) return;
    const errorMessage = messageOf(error);
    this.logger.error(`Polling failed for connection ${connection.id}: ${errorMessage}`);
    try {
      await bookkeeping('vcs.poll-log', () => this.vcsRepo.createVcsSyncLog({
        vcsConnectionId: connection.id,
        syncType: 'polling',
        issuesSynced: 0,
        issuesSkipped: 0,
        errorMessage,
        startedAt: startTime,
        completedAt: new Date(),
      }));
    } catch (logError) {
      this.logger.error(`Failed to write the polling sync log for connection ${connection.id}: ${messageOf(logError)}`);
    }
  }
}

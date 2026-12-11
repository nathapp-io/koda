import { isDeepStrictEqual } from 'node:util';
import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { ProjectsService } from '../projects/projects.service';
import { AfterCommitService } from '../permissions/after-commit.service';
import { VcsConnectionService, vcsTestTarget } from './vcs-connection.service';
import type { ManualImportOutcome } from './vcs-connection.service';
import { VcsSyncService, VcsTargetDriftError } from './vcs-sync.service';
import { VcsPrSyncService, type ApplyPrStatusesResult } from './vcs-pr-sync.service';
import type { VcsConnectionDomain } from './domain/vcs.domain';
import type { VcsIssue } from './types';
import type { SyncResultDto } from './dto/sync-result.dto';

/** How many isolated issue failures one deferred pass names in its error log before it summarises. */
const FULL_IMPORT_LOGGED_FAILURES = 10;

/**
 * What a deferred pass reports back about itself, beside what the fetch had already learned when it was
 * prepared (B2): the counts as they ran, the failures it collected, and why it stopped short.
 */
type DeferredImportOutcome = Pick<ManualImportOutcome, 'issuesSynced' | 'issuesSkipped' | 'errors'> & {
  startedAt: Date;
  stopped?: string;
};

/** External reads happen before the approval execution transaction, never in its apply callback. */
@Injectable()
export class VcsManualSync {
  private readonly logger = new Logger(VcsManualSync.name);

  constructor(
    private readonly projects: ProjectsService,
    private readonly connections: VcsConnectionService,
    private readonly sync: VcsSyncService,
    private readonly prSync: VcsPrSyncService,
    private readonly afterCommit: AfterCommitService,
  ) {}

  /**
   * US-004: the project's legacy record is the only target of the legacy sync routes. Its forge client —
   * and the encryption key it may need to open its PAT — comes from the resolver through the connection
   * service, so a manual sync needs no key of its own.
   */
  private async target(slug: string) {
    const project = await this.projects.findBySlug(slug);
    const connection = await this.connections.getFullByProject(project.id);
    return { project, connection };
  }

  private async assertTarget(projectId: string, connection: VcsConnectionDomain, authors: boolean) {
    const current = await this.connections.getFullByProject(projectId, { lock: true }).catch((error: unknown) => {
      if (error instanceof NotFoundAppException) throw new ValidationAppException({}, 'vcs');
      throw error;
    });
    if (!isDeepStrictEqual(vcsTestTarget(current), vcsTestTarget(connection)) ||
      (authors && current.allowedAuthors !== connection.allowedAuthors)) {
      throw new ValidationAppException({}, 'vcs');
    }
  }

  /**
   * US-008: the target of a per-repo sync — the record `repoId` names, of this project, and the one the
   * route read before the gate (`connectionId`). Read through the connection service, so a repo-bound
   * sync needs no collaborator the legacy one does not already have.
   */
  private async repoTarget(slug: string, repoId: string, connectionId: string) {
    const project = await this.projects.findBySlug(slug);
    const connection = await this.connections.getRepoRecord(project.id, repoId, connectionId);
    return { project, connection };
  }

  /**
   * The repo-bound counterpart of `assertTarget`: the same captured target re-read under its row lock, so
   * a record deleted, replaced, moved to another project or given another author filter between the read
   * and the write is refused. A record that is gone is the same refusal, not a 404 that a per-write check
   * could not answer.
   */
  private async assertRepoTarget(
    projectId: string,
    repoId: string,
    captured: VcsConnectionDomain,
    authors: boolean,
  ) {
    const current = await this.connections.getRepoRecord(projectId, repoId, captured.id, { lock: true })
      .catch((error: unknown) => {
        if (error instanceof NotFoundAppException) throw new ValidationAppException({}, 'vcs');
        throw error;
      });
    if (!isDeepStrictEqual(vcsTestTarget(current), vcsTestTarget(captured)) ||
      (authors && current.allowedAuthors !== captured.allowedAuthors)) {
      throw new ValidationAppException({}, 'vcs');
    }
  }

  async syncIssue(slug: string, issueNumber: string): Promise<SyncResultDto> {
    const { project, connection } = await this.target(slug);
    const provider = await this.connections.providerFor(connection, 'read');
    const issue = await provider.fetchIssue(parseInt(issueNumber, 10));
    return this.applyIssue(project, connection, issue);
  }

  async prepareSyncIssue(slug: string, issueNumber: string): Promise<() => Promise<SyncResultDto>> {
    const { project, connection } = await this.target(slug);
    const provider = await this.connections.providerFor(connection, 'read');
    const issue = await provider.fetchIssue(parseInt(issueNumber, 10));
    return async () => {
      await this.assertTarget(project.id, connection, false);
      return this.applyIssue(project, connection, issue);
    };
  }

  private async applyIssue(project: { id: string; key: string }, connection: VcsConnectionDomain, issue: VcsIssue): Promise<SyncResultDto> {
    // A single explicit import ignores allowedAuthors, matching the existing manual endpoint.
    const result = await this.sync.syncIssue(project, issue, 'manual', connection, 'vcs.sync.issue');
    // Keep the existing public 409 contract (also fails a deferred execution).
    if (result.action === 'skipped') throw new HttpException('Issue already synced', HttpStatus.CONFLICT);
    return {
      syncType: 'manual', issuesSynced: 1, issuesSkipped: 0,
      tickets: result.ticketNumber ? [{ ref: `${project.key}-${result.ticketNumber}`, title: issue.title }] : [],
    };
  }

  async syncAll(slug: string): Promise<SyncResultDto> {
    const { project, connection } = await this.target(slug);
    return this.summary(project, await this.sync.fullSync(project, connection));
  }

  /**
   * US-008: the immediate import behind Sync now. It runs the same pass `syncAll` does — `fullSync`, whose
   * provider comes from the resolver and whose writes are isolated per issue — with the repo-bound record
   * pinned to `repoId` as its target, and then writes the record's own `manual` sync log, so the
   * Repositories page shows this sync as the record's last one.
   *
   * B2: the pass hands the record what its fetch learned — the newest issue update and whether it was
   * capped — instead of the completion time, so a manual sync never moves the polling cursor past issues
   * it did not import.
   */
  async syncAllForRepo(slug: string, repoId: string, connectionId: string): Promise<SyncResultDto> {
    const startedAt = new Date();
    const { project, connection } = await this.repoTarget(slug, repoId, connectionId);
    const result = await this.sync.fullSync(project, connection);
    await this.connections.recordManualImport(connection.id, {
      issuesSynced: result.issuesSynced,
      issuesSkipped: result.issuesSkipped,
      startedAt,
      cursor: result.cursor,
      capped: result.capped,
      errors: result.errors,
      stopped: result.stopped,
    });
    return this.summary(project, result);
  }

  /**
   * Review 2026-11-14 (BUG-2): an approved full import runs as its own isolated pass after the approval
   * transaction commits, instead of inside that transaction with `isolate: false`.
   *
   * The fetch of up to a thousand issues cannot be undone by a rollback, and one failed issue write rolled
   * the whole import back. So the prepared closure only rechecks the target and queues the pass with
   * `AfterCommitService.defer`: it runs once the approval committed, and every issue write is isolated.
   * What the approval records is what the fetch learned — how many issues the import will process and
   * whether the provider had more — because no preview can know that before the request executes.
   *
   * A rejected deferred pass is not the approval's failure: the approval is already durable, so the pass
   * reports through the log — as do the per-issue failures `isolate` collects instead of rejecting.
   * `defer` answering false means no transaction owns this call — nothing has committed, so a failure
   * there is the caller's.
   *
   * Review-1119 (US-006, B1): the target check the closure runs happens inside the approval's transaction,
   * and that lock is released with it. The pass therefore revalidates the same captured connection and
   * author filter inside every issue write's own transaction (`revalidateTarget`), so a disconnect, a
   * repository change or a tightened `allowedAuthors` that commits in between lands before a write that
   * would import from the old target: that write is refused, nothing is written, and the pass stops.
   */
  async prepareSyncAll(slug: string): Promise<() => Promise<SyncResultDto>> {
    const { project, connection } = await this.target(slug);
    const provider = await this.connections.providerFor(connection, 'read');
    const { issues, capped } = await provider.fetchIssues();
    const filtered = this.sync.filterByAllowedAuthors(issues, connection.allowedAuthors);
    const checkTarget = () => this.assertTarget(project.id, connection, true);
    return this.deferredFullImport(project, connection, filtered, capped, checkTarget, this.driftOn(checkTarget));
  }

  /**
   * US-008: the deferred import behind an approved Sync now — `prepareSyncAll` for the record pinned to
   * `repoId`, read through `getRepoRecord` so this service gains no collaborator of its own. The pass
   * records its outcome on that record, so an approved sync updates the last sync the page shows exactly
   * as an immediate one does (review round 1, F1).
   */
  async prepareSyncAllForRepo(slug: string, repoId: string, connectionId: string): Promise<() => Promise<SyncResultDto>> {
    const { project, connection } = await this.repoTarget(slug, repoId, connectionId);
    const provider = await this.connections.providerFor(connection, 'read');
    const { issues, capped, cursor } = await provider.fetchIssues();
    const filtered = this.sync.filterByAllowedAuthors(issues, connection.allowedAuthors);
    const checkTarget = () => this.assertRepoTarget(project.id, repoId, connection, true);
    return this.deferredFullImport(
      project, connection, filtered, capped, checkTarget, this.driftOn(checkTarget),
      (outcome) => this.recordImported(connection.id, { ...outcome, cursor, capped }),
    );
  }

  /**
   * The deferred full import both prepared syncs share (see `prepareSyncAll`): the closure rechecks the
   * captured target, queues the isolated pass with its per-write revalidation, and answers what the fetch
   * learned. `checkTarget` refuses a target that already changed; `revalidateTarget` is its per-write twin,
   * which turns the same refusal into the error the pass stops on. `onImported` is the target's own
   * bookkeeping of the pass (a repo-bound record's sync log and last-sync stamp); the legacy prepared import
   * passes none, so it keeps writing what it wrote before.
   */
  private async deferredFullImport(
    project: { id: string; key: string },
    connection: VcsConnectionDomain,
    filtered: VcsIssue[],
    capped: boolean,
    checkTarget: () => Promise<void>,
    revalidateTarget: () => Promise<void>,
    onImported?: (outcome: DeferredImportOutcome) => Promise<void>,
  ): Promise<() => Promise<SyncResultDto>> {
    const importIssues = async () => {
      const startedAt = new Date();
      const { errors, stopped, issuesSynced, issuesSkipped } = await this.sync.syncIssues(
        project, filtered, connection, 'vcs.sync.all', { isolate: true, revalidate: revalidateTarget },
      );
      // The refusal that ended the pass is the one thing the truncated summary cannot carry: it is
      // reported on its own line, with its reason, whatever the per-issue failures before it.
      if (stopped !== undefined) this.logImportStopped(project.id, stopped);
      this.logImportFailures(project.id, errors);
      // The counts of the pass as it actually ran, a stopped one included: it imported what it imported.
      if (onImported !== undefined) await onImported({ issuesSynced, issuesSkipped, startedAt, errors, stopped });
    };
    return async () => {
      await checkTarget();
      const deferred = this.afterCommit.defer(async () => {
        try {
          await importIssues();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.logger.error(`VCS full import failed for project ${project.id}: ${message}`);
        }
      });
      if (!deferred) await importIssues();
      return {
        syncType: 'manual', issuesSynced: 0, issuesSkipped: 0, tickets: [],
        fetchedIssues: filtered.length, capped,
      };
    };
  }

  /**
   * Review round 1 (F1): record a deferred pass on the record it imported for. The approval is already
   * executed and the imported issues are durable, so a recording that fails is reported, never turned into
   * a failed execution — the same warning-only treatment the poller gives its own log.
   */
  private async recordImported(connectionId: string, outcome: ManualImportOutcome): Promise<void> {
    try {
      await this.connections.recordManualImport(connectionId, outcome);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`VCS sync log for connection ${connectionId} failed: ${message}`);
    }
  }

  /** A target check as the per-write refusal the pass stops on: `VcsTargetDriftError`, not a 4xx. */
  private driftOn(check: () => Promise<void>): () => Promise<void> {
    return async () => {
      try {
        await check();
      } catch (error) {
        if (error instanceof ValidationAppException) throw new VcsTargetDriftError();
        throw error;
      }
    };
  }

  /**
   * The pass stopped before the last fetched issue: a target-drift refusal, whose reason is the whole
   * report of what happened to the remaining issues (review-1119 US-006, B1). It is logged on its own
   * line because `logImportFailures` truncates its list — ten ordinary failures before the drift would
   * otherwise push the reason out of the log.
   */
  private logImportStopped(projectId: string, reason: string): void {
    this.logger.error(`VCS full import for project ${projectId} stopped: ${reason}`);
  }

  /**
   * `isolate` turns a failed issue write into an entry of the summary instead of a rejection, so these
   * entries are the only report a partially failed import gives: without this, a pass that imported
   * nothing but skipped every issue would look like a successful one. The message is bounded because the
   * array can hold one entry per fetched issue (up to a thousand), so the entry that stopped the pass is
   * not in it (`logImportStopped`).
   */
  private logImportFailures(projectId: string, errors: string[]): void {
    if (errors.length === 0) return;
    const shown = errors.slice(0, FULL_IMPORT_LOGGED_FAILURES).join('; ');
    const rest = errors.length - FULL_IMPORT_LOGGED_FAILURES;
    this.logger.error(
      `VCS full import for project ${projectId} failed ${errors.length} issue(s): ${shown}` +
      (rest > 0 ? `; … and ${rest} more` : ''),
    );
  }

  async syncPr(slug: string): Promise<ApplyPrStatusesResult> {
    const { project, connection } = await this.target(slug);
    const result = await this.prSync.syncPrStatus(project, connection, 'vcs.sync.pr');
    // Immediate sync already started its background extractions.
    return { ...result, extractions: [] };
  }

  async prepareSyncPr(slug: string): Promise<() => Promise<ApplyPrStatusesResult>> {
    const { project, connection } = await this.target(slug);
    const fetched = await this.prSync.fetchPrStatuses(project, connection);
    return async () => {
      await this.assertTarget(project.id, connection, false);
      return this.prSync.applyPrStatuses(project, connection, fetched, 'vcs.sync.pr', { isolate: false });
    };
  }

  async startPrExtractions(result: ApplyPrStatusesResult): Promise<void> {
    this.prSync.startExtractions(result.extractions);
  }

  private summary(project: { key: string }, result: Awaited<ReturnType<VcsSyncService['fullSync']>>): SyncResultDto {
    return {
      syncType: 'manual', issuesSynced: result.issuesSynced, issuesSkipped: result.issuesSkipped,
      tickets: result.createdTickets.map((ticket) => ({ ref: `${project.key}-${ticket.number}`, title: ticket.title })),
    };
  }
}

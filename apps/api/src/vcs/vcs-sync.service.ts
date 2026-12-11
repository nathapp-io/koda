import { Inject, Injectable } from '@nestjs/common';
import type { VcsConnectionDomain } from './domain/vcs.domain';
import { VcsIssue } from './types';
import { VcsCredentialResolver } from './vcs-credential.resolver';
import { IVcsRepository, VCS_REPOSITORY } from './domain/vcs.repository';
import {
  externalVcsIdFor,
  externalVcsRepoFor,
  LEGACY_IMPORT_IDENTITY,
  type VcsIdentityRepo,
  type VcsImportIdentity,
} from './external-vcs-id';
import { AuditRecorder } from '../audit/audit-recorder.service';
import type { VcsIssueAuditKey } from './vcs-audit';

/**
 * Result of syncing a single issue
 */
export interface SyncIssueResult {
  action: 'created' | 'skipped';
  ticketId?: string;
  ticketNumber?: number;
  ticketTitle?: string;
  reason?: string;
}

/**
 * Review-1119 US-006 (B1): the target an approved full import captured no longer matches, proven inside
 * an issue write's own transaction. It is a refusal, not a failed write: every remaining issue would be
 * refused the same way, so the pass stops instead of reporting one failure per fetched issue.
 */
export class VcsTargetDriftError extends Error {
  constructor(message = 'VCS connection or allowed authors changed after approval') {
    super(message);
    this.name = 'VcsTargetDriftError';
  }
}

/**
 * Revalidates the caller's captured import target. The repository runs it inside each issue write's
 * transaction, after that write's project lock and before its insert, so the check and the write share
 * one lock — taken in the same order approval execution takes its own (review-1119 US-006, B5).
 */
export type VcsTargetRevalidation = () => Promise<void>;

/** What one `syncIssues` pass leaves behind: the counts, the per-issue failures, and why it stopped short. */
export interface SyncIssuesResult {
  issuesSynced: number;
  issuesSkipped: number;
  createdTickets: Array<{ id: string; number: number; title: string }>;
  /**
   * The ordinary per-issue write failures, one entry per issue.
   *
   * Review-1119 US-006 (B1): a target-drift refusal is not one of them. It stops the pass, and the caller
   * logs `errors` truncated, so an entry appended after ten failures lost its reason — it now travels in
   * `stopped`, which the caller logs on its own.
   */
  errors: string[];
  /** Why the pass stopped before the last fetched issue (today: a target-drift refusal); absent otherwise. */
  stopped?: string;
}

export interface SyncIssuesOptions {
  isolate: boolean;
  /**
   * Review-1119 US-006 (B1): run before every issue write, inside its transaction. A deferred import
   * reaches its writes after the approval committed, so the target check that ran there holds no lock
   * any more; this one does.
   */
  revalidate?: VcsTargetRevalidation;
}

/**
 * What `fullSync` leaves behind: the pass's result, plus what its fetch learned about the repository's
 * cursor. B2: `cursor` is the only value the record's polling cursor may advance to (never the clock),
 * and `capped` marks a fetch that stopped before it had everything.
 */
export interface FullSyncResult extends SyncIssuesResult {
  cursor: Date | null;
  capped: boolean;
}

@Injectable()
export class VcsSyncService {
  constructor(
    @Inject(VCS_REPOSITORY) private readonly vcsRepo: IVcsRepository,
    private readonly audit: AuditRecorder,
    private readonly credentials: VcsCredentialResolver,
  ) {}

  /**
   * Sync a single issue into a ticket.
   *
   * Permissions P2 US-002: `auditKey` is the entry point that ran this (a sync route, the poller or the
   * webhook intake), so an import's entry names where the outside write came from.
   *
   * Review-1119 US-006 (B1): `revalidate` proves the caller's captured target unchanged inside the
   * write's transaction; a throw from it writes nothing.
   *
   * B3: the ticket records the identity of the repository `repo` is (`identity`, computed by
   * `importIdentity`). A caller importing a batch passes the identity it computed once, so the project's
   * records are read once per pass rather than once per issue.
   */
  async syncIssue(
    project: { id: string },
    issue: VcsIssue,
    syncMode: 'manual' | 'polling' | 'webhook',
    repo: VcsIdentityRepo,
    auditKey: VcsIssueAuditKey,
    revalidate?: VcsTargetRevalidation,
    identity?: VcsImportIdentity,
  ): Promise<SyncIssueResult> {
    const externalVcsId = externalVcsIdFor(repo, issue.number);
    const importIdentity = identity ?? await this.importIdentity(project.id, repo);

    // Dedup includes soft-deleted tickets (M11): a deleted import stays deleted.
    const existingTicket = await this.vcsRepo.findExistingTicketByExternalId(project.id, externalVcsId, importIdentity);

    if (existingTicket) {
      return {
        action: 'skipped',
        reason: 'Ticket with this external VCS ID already exists',
      };
    }

    // Allocate ticket number in transaction and create ticket. The entry is recorded inside that
    // attempt's transaction through the callback: wrapping the call in `audited` would start an outer
    // transaction, and `runWithTicketNumberRetry` refuses to retry inside one.
    const result = await this.vcsRepo.createTicketFromIssue(
      project,
      issue,
      externalVcsId,
      importIdentity.externalVcsRepo,
      async (ticket) => {
        await this.audit.record({
          key: auditKey,
          resourceType: 'ticket',
          resourceId: ticket.id,
          projectId: project.id,
          summary: `imported issue #${issue.number}`,
        });
      },
      revalidate,
    );

    // Review P2 remainder (US-003): another import of this issue won the race between the pre-check and
    // the insert. Outside a transaction that attempt is already rolled back, so this is a plain skip —
    // the same answer the pre-check gives. Inside an enclosing transaction the repository rethrows, so a
    // doomed transaction is never reported as a skip.
    if (!result) {
      return {
        action: 'skipped',
        reason: 'Ticket with this external VCS ID already exists',
      };
    }

    return {
      action: 'created',
      ticketId: result.id,
      ticketNumber: result.number,
      ticketTitle: result.title,
    };
  }

  /**
   * Filter issues by allowedAuthors
   */
  filterByAllowedAuthors(issues: VcsIssue[], allowedAuthorsJson: string): VcsIssue[] {
    try {
      const allowedAuthors = JSON.parse(allowedAuthorsJson) as string[];

      // If allowed authors list is empty, allow all
      if (allowedAuthors.length === 0) {
        return issues;
      }

      // Filter issues by author
      return issues.filter((issue) => allowedAuthors.includes(issue.authorLogin));
    } catch {
      // If parsing fails, allow all issues
      return issues;
    }
  }

  /**
   * Perform a full sync of all issues from the provider.
   *
   * The immediate manual sync. Review f-ee6758e4: a failed fetch propagates instead of being folded
   * into `errors`, which the caller discarded — that made a rejected GitLab issue continuation look
   * like a successful empty import, while the deferred path (`VcsManualSync.prepareSyncAll`) rejected
   * with the same failure. Individual issue writes stay best-effort (`isolate`), so their failures are
   * still listed in `errors` instead of aborting the batch (AC-29).
   *
   * B2: the fetch's `cursor` and `capped` travel back with the counts, so the caller advances the record's
   * polling cursor from what was actually fetched — never from a completion timestamp.
   */
  async fullSync(
    project: { id: string; key: string },
    connection: VcsConnectionDomain,
  ): Promise<FullSyncResult> {
    // US-004: the record's own credential, whatever it is (App grant, repository token, legacy PAT).
    const provider = await this.credentials.providerFor(connection, 'read');
    const { issues, cursor, capped } = await provider.fetchIssues();
    const result = await this.syncIssues(
      project, this.filterByAllowedAuthors(issues, connection.allowedAuthors), connection, 'vcs.sync.all', { isolate: true },
    );
    return { ...result, cursor, capped };
  }

  /**
   * B3: how `repo` addresses the tickets it imports, read from the project's own records.
   *
   * A record with no bound repository imports under the legacy identity (its issues predate the
   * identity, and a legacy record is the only one of its project). A repo-bound record imports under its
   * repository's identity, and may adopt the unqualified rows of the same repository only while it is the
   * project's only one for that owner and name — two repositories sharing `owner/name` cannot be told
   * apart by an unqualified id, and adopting it would skip one of them. A legacy record counts in that
   * check only when its forge differs: a legacy record of another forge names a different repository,
   * while one of the bound repo's own forge is that repo's unbound predecessor.
   */
  async importIdentity(projectId: string, repo: VcsIdentityRepo): Promise<VcsImportIdentity> {
    const externalVcsRepo = externalVcsRepoFor(repo);
    const bound = repo.fleetRepo;
    if (externalVcsRepo === null || bound === null || bound === undefined) return LEGACY_IMPORT_IDENTITY;

    const records = await this.vcsRepo.findVcsConnectionsByProjectId(projectId);
    const sharedName = records.some((other) => {
      const otherIdentity = externalVcsRepoFor(other);
      if (otherIdentity === externalVcsRepo) return false;  // this repository's own record
      if (!sameNames(other, bound)) return false;           // names another repository entirely
      if (otherIdentity !== null) return true;              // a bound record: another repository
      // A legacy record has no bound repository, so it has no identity to compare — but its forge is known.
      // Under this repository's own forge it is this repository's predecessor (the record the migration left
      // unbound, or the one the repo-bound record copied its casing from), whose unqualified rows are this
      // repository's own imports: adopting them is right. Under another forge it names a DIFFERENT
      // repository that happens to share `owner/name`, and its rows are that repository's — adopting one
      // would silently skip this repository's issue, which is the bug the identity exists to fix.
      return other.provider.toLowerCase() !== bound.provider.toLowerCase();
    });
    return { externalVcsRepo, legacyFallback: !sharedName };
  }

  /** Deferred callers propagate the first failure so the enclosing transaction rolls back. */
  async syncIssues(
    project: { id: string; key: string },
    issues: VcsIssue[],
    repo: VcsIdentityRepo,
    auditKey: VcsIssueAuditKey,
    { isolate, revalidate }: SyncIssuesOptions,
  ): Promise<SyncIssuesResult> {
    const identity = await this.importIdentity(project.id, repo);
    const createdTickets: Array<{ id: string; number: number; title: string }> = [];
    const errors: string[] = [];
    let issuesSynced = 0;
    let issuesSkipped = 0;
    let stopped: string | undefined;
    for (const issue of issues) {
      try {
        const result = await this.syncIssue(project, issue, 'manual', repo, auditKey, revalidate, identity);
        if (result.action === 'created') {
          issuesSynced++;
          if (result.ticketId && result.ticketNumber) {
            createdTickets.push({ id: result.ticketId, number: result.ticketNumber, title: result.ticketTitle ?? issue.title });
          }
        } else {
          issuesSkipped++;
        }
      } catch (error) {
        if (!isolate) throw error;
        if (error instanceof VcsTargetDriftError) {
          // Review-1119 US-006 (B1): the target is gone or changed. Each remaining write would be refused
          // the same way, so stop here and report the refusal once instead of once per fetched issue. It is
          // reported through `stopped` rather than as one more `errors` entry, because the caller logs
          // `errors` truncated: behind ten ordinary failures the reason would never be printed.
          stopped = error.message;
          break;
        }
        const errorMsg = error instanceof Error ? error.message : 'Unknown error';
        errors.push(`Issue ${issue.number}: ${errorMsg}`);
        issuesSkipped++;
      }
    }
    return { issuesSynced, issuesSkipped, createdTickets, errors, stopped };
  }
}

/**
 * Whether a record and a bound repository carry the same owner and name, whatever the forge. Case is
 * ignored even for GitLab, whose namespaces are case-sensitive: reading a case-only difference as "the
 * same repository" only makes the identity more conservative (it declines the legacy fallback, so an old
 * row is imported again rather than silently skipped), while missing a real collision would drop an issue.
 */
function sameNames(
  record: { repoOwner: string; repoName: string },
  repo: { owner: string; name: string },
): boolean {
  return record.repoOwner.toLowerCase() === repo.owner.toLowerCase()
    && record.repoName.toLowerCase() === repo.name.toLowerCase();
}

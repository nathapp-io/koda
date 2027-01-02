import type { ConnectionRepo } from '../connection-pr-match';
import type { VcsImportIdentity } from '../external-vcs-id';
import type { VcsBoundRepoDomain, VcsConnectionDomain, VcsConnectionWithProjectDomain, VcsSyncLogDomain, VcsTicketDomain } from './vcs.domain';

export const VCS_REPOSITORY = Symbol('VCS_REPOSITORY');

export interface MergedPrTransitionInput {
  ticketId: string;
  externalRef: string | null;
  prUrl: string;
  mergedBy: string | null;
  mergeSha: string | null;
}

export interface CreateTicketFromIssueResult {
  id: string;
  number: number;
  title: string;
}

/**
 * Runs inside the ticket-number attempt's transaction, after the new ticket's insert (Permissions P2
 * US-002); the import's audit entry commits or rolls back with the ticket.
 */
export type OnTicketCreated = (ticket: { id: string; number: number }) => Promise<void>;

/**
 * Runs inside the ticket-number attempt's transaction, after the project row lock and before the insert
 * (review-1119 US-006, B1). A deferred import writes after the approval committed, so the connection lock
 * its target check held is gone: this is where each write re-reads the captured target under that lock,
 * and a throw here rolls the attempt back with nothing written.
 *
 * It runs after the project lock, not before it (review-1119 US-006, B5): approval execution locks the
 * project and then the connection, so the write path takes the same two rows in the same order.
 */
export type BeforeTicketInsert = () => Promise<void>;

export interface TicketLinkData {
  id: string;
  ticketId: string;
  prNumber: number | null;
  prState: string | null;
  url: string;
  externalRef: string | null;
  /** vcs | fleet (fleet C9 §1); absent on hand-built test rows, read as vcs. */
  source?: string;
  jobId?: string | null;
  ticket?: {
    id: string;
    status: string;
    projectId: string;
    number: number;
    externalVcsId: string | null;
  };
}

export interface CreateVcsConnectionData {
  projectId: string;
  provider: string;
  repoOwner: string;
  repoName: string;
  encryptedToken: string | null;
  fleetRepoId?: string | null;
  syncMode: string;
  allowedAuthors: string;
  pollingIntervalMs: number;
  webhookSecret: string | null;
  isActive: boolean;
}

export interface UpdateVcsConnectionData {
  encryptedToken?: string;
  syncMode?: string;
  allowedAuthors?: string;
  pollingIntervalMs?: number;
  webhookSecret?: string | null;
  lastSyncedAt?: Date;
}

export interface CreateVcsSyncLogData {
  vcsConnectionId: string;
  syncType: string;
  issuesSynced: number;
  issuesSkipped: number;
  errorMessage?: string;
  startedAt: Date;
  completedAt: Date;
}

export interface OutboxDedupQuery {
  projectId: string;
  eventType: string;
  eventId: string;
  statuses: string[];
  since: Date;
}

/**
 * M12: outcome of the single TicketLink.prState write. `already-merged` is the
 * terminal-state skip; `not-found` means the link vanished between the caller's
 * lookup and the write (so the caller must not report it as already merged).
 * `state-changed` means a prepared sync's expected state no longer matches the locked row.
 */
export type PrStateWriteResult = 'updated' | 'already-merged' | 'not-found' | 'state-changed';

/**
 * Review B1: the outcome of that write. `previousState` is the state the write actually replaced,
 * read under the row lock inside the write's own transaction — never the caller's pre-transaction
 * snapshot. Change detection and the audit summary use it, so a change another writer interleaved
 * between the lookup and the write is still recorded once, and a state another writer already stored
 * is not recorded a second time.
 */
export interface PrStateWriteOutcome {
  result: PrStateWriteResult;
  /** The stored `prState` before this write; `null` when the link had none or no longer exists. */
  previousState: string | null;
}

export interface IVcsRepository {
  // Ticket + Issue operations
  /**
   * The project's ticket for an issue, under the identity the importing record uses (B3).
   *
   * Exact identity first. A repo-bound record whose repository is the project's only one for that owner
   * and name also adopts the unqualified rows (`externalVcsRepo` NULL) that every import wrote before the
   * identity existed — otherwise binding a record would import its whole history a second time.
   */
  findExistingTicketByExternalId(
    projectId: string,
    externalVcsId: string,
    identity?: VcsImportIdentity,
  ): Promise<VcsTicketDomain | null>;
  /**
   * Review P2 remainder (US-003): the import insert. Null means another import of the same
   * (projectId, externalVcsId) won the race while this call ran outside any transaction — the caller
   * reports `skipped`. Inside an enclosing transaction the violation is rethrown, because that
   * transaction is already aborted.
   *
   * B3: the row carries the importing record's repository identity (`externalVcsRepo`, null for a legacy
   * record), so two repositories that share `owner/name` hold their own ticket for the same issue number.
   *
   * Review-1119 (US-006, B1): `beforeInsert` revalidates the caller's captured target inside this
   * attempt's transaction, so the target cannot change between the check and the write.
   */
  createTicketFromIssue(
    project: { id: string },
    issue: { number: number; title: string; body: string | null },
    externalVcsId: string,
    externalVcsRepo: string | null,
    onCreated?: OnTicketCreated,
    beforeInsert?: BeforeTicketInsert,
  ): Promise<CreateTicketFromIssueResult | null>;

  // TicketLink operations
  /** C9 §3.6: active PR links of the project that belong to the connection's repo (D458). */
  findActiveTicketLinksWithPrs(projectId: string, repo: ConnectionRepo): Promise<TicketLinkData[]>;
  /** C9 §3.6, #849: every link of the project for PR `prNumber` of the connection's repo (D458), oldest first. */
  findTicketLinksForConnectionPr(projectId: string, repo: ConnectionRepo, prNumber: number): Promise<TicketLinkData[]>;
  /**
   * M12: the only TicketLink.prState write. `merged` is terminal: a link already
   * merged is left unchanged. Resolves `updated` when the row changed,
   * `already-merged` when it was skipped, and `not-found` when no such link exists.
   *
   * Review B1: the stored state is read under the row lock in the same transaction as the write, so
   * the outcome's `previousState` is authoritative for both change detection and the audit summary.
   */
  // Sync passes expectedState from preparation; a mismatch under the row lock returns state-changed.
  // Webhooks omit it so an explicit reopen retains its existing semantics.
  updateTicketLinkWithPrState(id: string, prState: string, options?: { expectedState: string | null }): Promise<PrStateWriteOutcome>;

  // Merged PR auto-transition: true only when a live, currently IN_PROGRESS ticket was transitioned.
  applyMergedPrTransition(input: MergedPrTransitionInput): Promise<boolean>;

  // Ticket lookup (for webhook synchronize handler)
  findTicketWithProject(ticketId: string): Promise<{ id: string; number: number; externalVcsId: string | null; project: { id: string; key: string } } | null>;

  // VcsConnection operations
  findProjectById(projectId: string): Promise<{ id: string } | null>;
  /** lock requires an active caller-owned transaction and holds the row through its commit. */
  findVcsConnectionByProjectId(projectId: string, options?: { lock: boolean }): Promise<VcsConnectionDomain | null>;
  /** The repo-bound connection, optionally locked inside the caller's transaction. */
  findVcsConnectionByRepoId(fleetRepoId: string, options?: { lock: boolean }): Promise<VcsConnectionDomain | null>;
  /** Every record of a live project, ordered by creation time then id. */
  findVcsConnectionsByProjectId(projectId: string): Promise<VcsConnectionDomain[]>;
  /** Project record matching this repo identity; bound record wins over legacy. */
  findVcsConnectionForRepo(projectId: string, owner: string, name: string): Promise<VcsConnectionDomain | null>;
  /** A project's FleetRepo projection, or null when repo is not in that project. */
  findProjectRepo(projectId: string, repoId: string): Promise<VcsBoundRepoDomain | null>;
  /** The connection by id while its project lives; null for a deleted project's connection (US-002). */
  findVcsConnectionById(connectionId: string): Promise<VcsConnectionWithProjectDomain | null>;
  /** The connection of a live (not soft-deleted) project by slug; null for any miss. */
  findVcsConnectionByProjectSlug(slug: string): Promise<VcsConnectionWithProjectDomain | null>;
  /** Active polling connections of live projects — exactly the ones boot resumes (US-002). */
  findPollingConnections(): Promise<VcsConnectionWithProjectDomain[]>;
  createVcsConnection(data: CreateVcsConnectionData): Promise<VcsConnectionDomain>;
  updateVcsConnection(projectId: string, data: UpdateVcsConnectionData): Promise<VcsConnectionDomain>;
  /**
   * `gate-secret` (US-003): update the connection `connectionId` only, scoped to its project, so a
   * connection deleted and recreated after the caller read it is never the row this write changes.
   * Null answers "that row is gone" — the caller refuses with 404 instead of writing a replacement.
   */
  updateVcsConnectionById(
    connectionId: string,
    projectId: string,
    data: UpdateVcsConnectionData,
  ): Promise<VcsConnectionDomain | null>;
  updateVcsConnectionLastSynced(connectionId: string, syncedAt: Date): Promise<void>;
  deleteVcsConnection(projectId: string): Promise<void>;
  /**
   * Review P2 remainder (US-002): the project was soft-deleted, so its active connections stop polling.
   * Answers the ids it deactivated (empty when it had none), so the caller removes exactly those
   * schedules once the calling transaction committed.
   */
  deactivateConnectionsForProject(projectId: string): Promise<string[]>;

  // VcsSyncLog operations
  createVcsSyncLog(data: CreateVcsSyncLogData): Promise<VcsSyncLogDomain>;
  /** One newest sync log for each requested connection id. */
  findLatestSyncLogs(connectionIds: string[]): Promise<VcsSyncLogDomain[]>;
  /** Delete exactly the connection addressed, scoped to its owning project. */
  deleteVcsConnectionById(connectionId: string, projectId: string): Promise<boolean>;

  // Outbox dedup (cross-instance push deduplication)
  findPendingOutboxEvents(query: OutboxDedupQuery): Promise<{ id: string }[]>;
}

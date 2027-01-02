import { followedPr } from './followed-pr';
import { Injectable, Inject, Optional } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { bookkeeping } from '../action-context/audit-coverage';
import { isRecordNotFound, isUniqueViolation } from '../common/utils/prisma-errors';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Prisma, PrismaClient } from '../generated/prisma/client';
import type { Ticket, VcsSyncLog, VcsConnection } from '../generated/prisma/client';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import type { VcsBoundRepoDomain, VcsConnectionDomain, VcsConnectionWithProjectDomain, VcsSyncLogDomain, VcsProjectDomain, VcsTicketDomain } from './domain/vcs.domain';
import { LEGACY_IMPORT_IDENTITY, type VcsImportIdentity } from './external-vcs-id';
import { ConnectionRepo, linkMatchesConnection } from './connection-pr-match';
import { runWithTicketNumberRetry } from '../common/utils/ticket-number-retry';
import { VcsIssue } from './types';
import { VcsTicketEventRecorder } from './vcs-ticket-event.recorder';
import { TicketStatus, CommentType, ActivityType } from '../common/enums';
import {
  CreateTicketFromIssueResult,
  CreateVcsConnectionData,
  CreateVcsSyncLogData,
  IVcsRepository,
  MergedPrTransitionInput,
  OutboxDedupQuery,
  OnTicketCreated,
  BeforeTicketInsert,
  PrStateWriteOutcome,
  TicketLinkData,
  UpdateVcsConnectionData,
} from './domain/vcs.repository';

@Injectable()
export class PrismaVcsRepository implements IVcsRepository {
  constructor(
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly prisma: PrismaService<PrismaClient>,
    /** #849: absent only where the repository is built by hand; `VcsModule` always provides it. */
    @Optional() private readonly ticketEvents?: VcsTicketEventRecorder,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  // ---------------------------------------------------------------------------
  // Domain mappers
  // ---------------------------------------------------------------------------

  private toConnectionDomain(m: VcsConnection & { fleetRepo: VcsBoundRepoDomain | null }): VcsConnectionDomain {
    return {
      id: m.id, projectId: m.projectId, provider: m.provider,
      repoOwner: m.repoOwner, repoName: m.repoName, encryptedToken: m.encryptedToken,
      fleetRepoId: m.fleetRepoId,
      fleetRepo: m.fleetRepo ? {
        id: m.fleetRepo.id, provider: m.fleetRepo.provider, owner: m.fleetRepo.owner,
        name: m.fleetRepo.name, host: m.fleetRepo.host,
        githubInstallationId: m.fleetRepo.githubInstallationId,
      } : null,
      syncMode: m.syncMode, allowedAuthors: m.allowedAuthors, pollingIntervalMs: m.pollingIntervalMs,
      webhookSecret: m.webhookSecret, isActive: m.isActive, lastSyncedAt: m.lastSyncedAt,
      createdAt: m.createdAt, updatedAt: m.updatedAt,
    };
  }

  private toProjectDomain(m: { id: string; key: string; slug: string }): VcsProjectDomain {
    return { id: m.id, key: m.key, slug: m.slug };
  }

  private toConnectionWithProjectDomain(m: VcsConnection & {
    fleetRepo: VcsBoundRepoDomain | null;
    project: { id: string; key: string; slug: string };
  }): VcsConnectionWithProjectDomain {
    return { ...this.toConnectionDomain(m), project: this.toProjectDomain(m.project) };
  }

  private toSyncLogDomain(m: VcsSyncLog): VcsSyncLogDomain {
    return {
      id: m.id, vcsConnectionId: m.vcsConnectionId, syncType: m.syncType,
      issuesSynced: m.issuesSynced, issuesSkipped: m.issuesSkipped,
      errorMessage: m.errorMessage, startedAt: m.startedAt,
      completedAt: m.completedAt,
    };
  }

  private toTicketDomain(t: Ticket): VcsTicketDomain {
    return { id: t.id, number: t.number, externalVcsId: t.externalVcsId, externalVcsRepo: t.externalVcsRepo };
  }

  // ---------------------------------------------------------------------------
  // Project
  // ---------------------------------------------------------------------------

  async findProjectById(projectId: string): Promise<{ id: string } | null> {
    return this.db.project.findUnique({ where: { id: projectId }, select: { id: true } });
  }

  // ---------------------------------------------------------------------------
  // VcsConnection
  // ---------------------------------------------------------------------------

  async findVcsConnectionByProjectId(projectId: string, options?: { lock: boolean }): Promise<VcsConnectionDomain | null> {
    if (options?.lock) {
      // The caller owns the transaction, keeping this lock through drift validation and all writes.
      if (!this.txManager.isInTransaction()) throw new Error('Connection locking requires an active transaction');
      const rows = await this.db.$queryRaw<VcsConnection[]>`
        SELECT * FROM "VcsConnection" WHERE "projectId" = ${projectId} AND "fleetRepoId" IS NULL FOR UPDATE
      `;
      if (!rows[0]) return null;
      const related = await this.db.vcsConnection.findUniqueOrThrow({
        where: { id: rows[0].id }, select: { fleetRepo: true },
      });
      return this.toConnectionDomain({ ...rows[0], fleetRepo: related.fleetRepo });
    }
    const m = await this.db.vcsConnection.findFirst({ where: { projectId, fleetRepoId: null }, include: { fleetRepo: true } });
    return m ? this.toConnectionDomain(m) : null;
  }

  async findVcsConnectionByRepoId(fleetRepoId: string, options?: { lock: boolean }): Promise<VcsConnectionDomain | null> {
    if (options?.lock) {
      if (!this.txManager.isInTransaction()) throw new Error('Connection locking requires an active transaction');
      const rows = await this.db.$queryRaw<VcsConnection[]>`
        SELECT * FROM "VcsConnection" WHERE "fleetRepoId" = ${fleetRepoId} FOR UPDATE
      `;
      const row = rows[0];
      if (!row) return null;
      const related = await this.db.vcsConnection.findUniqueOrThrow({ where: { id: row.id }, select: { fleetRepo: true } });
      return this.toConnectionDomain({ ...row, fleetRepo: related.fleetRepo });
    }
    const row = await this.db.vcsConnection.findUnique({ where: { fleetRepoId }, include: { fleetRepo: true } });
    return row ? this.toConnectionDomain(row) : null;
  }

  async findVcsConnectionsByProjectId(projectId: string): Promise<VcsConnectionDomain[]> {
    const rows = await this.db.vcsConnection.findMany({
      where: { projectId, project: { deletedAt: null } }, include: { fleetRepo: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => this.toConnectionDomain(row));
  }

  async findVcsConnectionForRepo(projectId: string, owner: string, name: string): Promise<VcsConnectionDomain | null> {
    const rows = await this.db.vcsConnection.findMany({
      where: { projectId, isActive: true, project: { deletedAt: null } }, include: { fleetRepo: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const matches = rows.filter((row) => row.provider === 'github'
      ? row.repoOwner.toLowerCase() === owner.toLowerCase() && row.repoName.toLowerCase() === name.toLowerCase()
      : row.repoOwner === owner && row.repoName === name);
    const selected = matches.find((row) => row.fleetRepoId !== null) ?? matches[0];
    return selected ? this.toConnectionDomain(selected) : null;
  }

  async findProjectRepo(projectId: string, repoId: string): Promise<VcsBoundRepoDomain | null> {
    return this.db.fleetRepo.findFirst({
      where: { id: repoId, projectId },
      select: { id: true, provider: true, owner: true, name: true, host: true, githubInstallationId: true },
    });
  }

  async findVcsConnectionById(connectionId: string): Promise<VcsConnectionWithProjectDomain | null> {
    // Review P2 remainder (US-002): a deleted project's connection is gone for polling, so the next
    // tick unschedules it (a `findFirst`, since the project filter is not a unique key).
    const m = await this.db.vcsConnection.findFirst({
      where: { id: connectionId, project: { deletedAt: null } },
      include: { project: true, fleetRepo: true },
    });
    return m ? this.toConnectionWithProjectDomain(m) : null;
  }

  async findVcsConnectionByProjectSlug(slug: string): Promise<VcsConnectionWithProjectDomain | null> {
    const m = await this.db.vcsConnection.findFirst({
      where: { fleetRepoId: null, project: { slug, deletedAt: null } },
      include: { project: true, fleetRepo: true },
    });
    return m ? this.toConnectionWithProjectDomain(m) : null;
  }

  async findPollingConnections(): Promise<VcsConnectionWithProjectDomain[]> {
    // Review P2 remainder (US-002): a soft-deleted project is never polled, so boot does not resume it.
    const rows = await this.db.vcsConnection.findMany({
      where: { syncMode: 'polling', isActive: true, project: { deletedAt: null } },
      include: { project: true, fleetRepo: true },
    });
    return rows.map((m) => this.toConnectionWithProjectDomain(m));
  }

  async createVcsConnection(data: CreateVcsConnectionData): Promise<VcsConnectionDomain> {
    return this.toConnectionDomain(await this.db.vcsConnection.create({ data, include: { fleetRepo: true } }));
  }

  async updateVcsConnection(
    projectId: string,
    data: UpdateVcsConnectionData,
  ): Promise<VcsConnectionDomain> {
    await this.db.vcsConnection.updateMany({ where: { projectId, fleetRepoId: null }, data });
    const row = await this.findVcsConnectionByProjectId(projectId);
    if (!row) throw new NotFoundAppException({}, 'vcs');
    return row;
  }

  /**
   * `gate-secret` (US-003, F1): the write is conditional on the connection the caller read, so the
   * check and the write are one statement. A connection deleted and recreated in between makes this
   * target a row that no longer exists: Prisma answers P2025, which is null here, and the service
   * refuses with 404 `vcs` instead of updating the replacement through its project id.
   */
  async updateVcsConnectionById(
    connectionId: string,
    projectId: string,
    data: UpdateVcsConnectionData,
  ): Promise<VcsConnectionDomain | null> {
    try {
      const row = await this.db.vcsConnection.update({
        where: { id: connectionId, projectId },
        data,
        include: { fleetRepo: true },
      });
      return this.toConnectionDomain(row);
    } catch (error) {
      if (isRecordNotFound(error)) return null;
      throw error;
    }
  }

  /** M10: the poll cursor, the newest issue update seen (never "now"). */
  async updateVcsConnectionLastSynced(connectionId: string, syncedAt: Date): Promise<void> {
    await this.db.vcsConnection.update({
      where: { id: connectionId },
      data: { lastSyncedAt: syncedAt },
    });
  }

  async deleteVcsConnection(projectId: string): Promise<void> {
    await this.db.vcsConnection.deleteMany({ where: { projectId, fleetRepoId: null } });
  }

  async deleteVcsConnectionById(connectionId: string, projectId: string): Promise<boolean> {
    const result = await this.db.vcsConnection.deleteMany({ where: { id: connectionId, projectId } });
    return result.count === 1;
  }

  /**
   * Review P2 remainder (US-002): the soft-deleted project's active connections stop polling.
   *
   * One statement, so the rows answered are exactly the rows that changed — no read-then-write window in
   * which a connection activated concurrently is left active but unscheduled.
   */
  async deactivateConnectionsForProject(projectId: string): Promise<string[]> {
    const rows = await this.db.vcsConnection.updateManyAndReturn({
      where: { projectId, isActive: true },
      data: { isActive: false },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  // ---------------------------------------------------------------------------
  // VcsSyncLog
  // ---------------------------------------------------------------------------

  async createVcsSyncLog(data: CreateVcsSyncLogData): Promise<VcsSyncLogDomain> {
    return this.toSyncLogDomain(await this.db.vcsSyncLog.create({ data }));
  }

  async findLatestSyncLogs(connectionIds: string[]): Promise<VcsSyncLogDomain[]> {
    if (connectionIds.length === 0) return [];
    const logs = await this.db.$queryRaw<VcsSyncLog[]>(Prisma.sql`
      SELECT DISTINCT ON ("vcsConnectionId") * FROM "VcsSyncLog"
      WHERE "vcsConnectionId" IN (${Prisma.join(connectionIds)})
      ORDER BY "vcsConnectionId", "startedAt" DESC, "id" DESC
    `);
    return logs.map((log) => this.toSyncLogDomain(log));
  }

  // ---------------------------------------------------------------------------
  // Ticket + Issue
  // ---------------------------------------------------------------------------

  /**
   * Check whether a ticket with the given externalVcsId already exists in the project.
   * Includes soft-deleted tickets, so a deleted import is never re-imported (M11).
   */
  async findExistingTicketByExternalId(
    projectId: string,
    externalVcsId: string,
    identity: VcsImportIdentity = LEGACY_IMPORT_IDENTITY,
  ): Promise<VcsTicketDomain | null> {
    const exact = await this.db.ticket.findFirst({
      where: { projectId, externalVcsId, externalVcsRepo: identity.externalVcsRepo },
    });
    if (exact) return this.toTicketDomain(exact);
    if (identity.externalVcsRepo === null || !identity.legacyFallback) return null;

    // B3 backward compatibility: an issue imported before the repository identity existed carries only
    // `owner/repo#N`. The importing record adopts that row while no other repository of the project names
    // the same owner and name — with one, the row cannot be attributed to either, and adopting it would
    // skip the other repository's issue (the bug the identity fixes).
    const legacy = await this.db.ticket.findFirst({
      where: { projectId, externalVcsId, externalVcsRepo: null },
    });
    return legacy ? this.toTicketDomain(legacy) : null;
  }

  /**
   * Create a ticket from a VCS issue inside a transaction.
   * Allocates ticket number as MAX(number)+1 scoped to the project; retried on a concurrent-number conflict (M6).
   * `onCreated` runs inside the same attempt, after the insert, so a failure in it rolls the ticket back
   * and is not retried as a number conflict (Permissions P2 US-002).
   *
   * Review P2 remainder (US-003): the project holds one ticket per externalVcsId, so the insert decides an
   * import race. Outside a transaction this attempt owns its transaction and the retry helper has already
   * rolled it back when the P2002 arrives, so a lost race answers null (the caller reports `skipped`).
   * Inside an enclosing transaction the attempt never owned one: the violation has aborted the caller's
   * transaction, so answering null would hide a doomed transaction — it is rethrown instead. The ambient
   * state is captured before the retry helper runs, because the helper's own `run` would report the
   * attempt's transaction rather than the caller's.
   *
   * Review-1119 (US-006, B1): `beforeInsert` runs inside the attempt, and takes its own lock. A
   * deferred import reaches this after the approval committed, so this is the only place its target can
   * still be proven unchanged: the lock it takes is the one the connection writes wait on, and a throw
   * here leaves the attempt with nothing to roll back.
   *
   * Review-1119 (US-006, B5): the project row is locked *first*, because every approval execution locks
   * it before it reaches a VCS command (`ApprovalExecutionService` → `lockProjectSlug`, then
   * `VcsConnectionService.update` locking the connection row). Taking the connection row first here puts
   * two writers on the same project in opposite orders, which is a real PostgreSQL deadlock: an import
   * overlapping another VCS approval loses a ticket write, and the approval fails with it.
   */
  async createTicketFromIssue(
    project: { id: string },
    issue: VcsIssue,
    externalVcsId: string,
    externalVcsRepo: string | null,
    onCreated?: OnTicketCreated,
    beforeInsert?: BeforeTicketInsert,
  ): Promise<CreateTicketFromIssueResult | null> {
    const inTransaction = this.txManager.isInTransaction();
    try {
      return await runWithTicketNumberRetry(this.txManager, async () => {
        // Fence every import entry point against project deletion. The delete's UPDATE takes
        // this same row lock, so either the import (including audit) commits first, or a
        // stale fetch observes the tombstone after waiting and cannot allocate/insert.
        const live = await this.db.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "Project" WHERE "id" = ${project.id} AND "deletedAt" IS NULL FOR UPDATE
        `;
        if (live.length === 0) throw new NotFoundAppException({}, 'projects');

        // Revalidate the captured import target only after the project lock, in the same order every
        // approval execution takes its locks (see the doc comment above).
        if (beforeInsert) await beforeInsert();

        const lastTicket = await this.db.ticket.findFirst({
          where: { projectId: project.id },
          orderBy: { number: 'desc' },
        });

        const nextNumber = (lastTicket?.number ?? 0) + 1;

        const ticket = await this.db.ticket.create({
          data: {
            projectId: project.id,
            number: nextNumber,
            type: 'TASK',
            title: issue.title,
            description: issue.body,
            status: 'CREATED',
            priority: 'MEDIUM',
            externalVcsId,
            externalVcsRepo,
            externalVcsUrl: issue.url,
            vcsSyncedAt: new Date(),
          },
        });

        if (onCreated) await onCreated({ id: ticket.id, number: ticket.number });

        return {
          id: ticket.id,
          number: ticket.number,
          title: ticket.title,
        };
      });
    } catch (error) {
      if (!inTransaction && isUniqueViolation(error, 'externalVcsId')) return null;
      throw error;
    }
  }

  async findTicketWithProject(
    ticketId: string,
  ): Promise<{ id: string; number: number; externalVcsId: string | null; project: { id: string; key: string } } | null> {
    return this.db.ticket.findUnique({
      where: { id: ticketId },
      select: {
        id: true,
        number: true,
        externalVcsId: true,
        project: { select: { id: true, key: true } },
      },
    });
  }

  // ---------------------------------------------------------------------------
  // TicketLink
  // ---------------------------------------------------------------------------

  /**
   * Active PR links of the project that belong to the connection's repo (C9 §3.6, D458).
   * The DB narrows by project and state; the repo match runs here (plan P2: no LIKE wildcards).
   */
  async findActiveTicketLinksWithPrs(projectId: string, repo: ConnectionRepo): Promise<TicketLinkData[]> {
    const rows = (await this.db.ticketLink.findMany({
      include: {
        ticket: {
          select: {
            id: true,
            status: true,
            projectId: true,
            number: true,
            externalVcsId: true,
          },
        },
      },
      where: {
        prNumber: { not: null },
        ...followedPr(new Date()),
        ticket: { projectId, deletedAt: null },
      },
    })) as TicketLinkData[];
    return rows.filter((link) => linkMatchesConnection(link, repo));
  }

  /**
   * Every link of the project for PR `prNumber` of the connection's repo; webhook lookups (C9 §3.6, D458).
   * #849: one PR can deliver several tickets, so the handlers write all of them. Oldest first.
   */
  async findTicketLinksForConnectionPr(projectId: string, repo: ConnectionRepo, prNumber: number): Promise<TicketLinkData[]> {
    const rows = (await this.db.ticketLink.findMany({
      where: { prNumber, ticket: { projectId } },
      include: {
        ticket: {
          select: {
            id: true,
            status: true,
            projectId: true,
            number: true,
            externalVcsId: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    })) as TicketLinkData[];
    return rows.filter((link) => linkMatchesConnection(link, repo));
  }

  /**
   * M12: the only TicketLink.prState write. A late or replayed event (fresh
   * delivery id, so replay protection lets it through) must not regress a merged
   * PR, so the write skips rows already `merged`.
   *
   * Review B1: the stored state is read under the row lock (`SELECT … FOR UPDATE`) in the same
   * transaction as the write, so `previousState` is the state this write really replaced instead of
   * a snapshot taken before the transaction. Two writers that both read `open` cannot both report a
   * change, and a change another writer interleaved between the caller's lookup and this write is
   * not lost. `count === 0` used to be ambiguous (already merged vs deleted); the locked read answers
   * it, so a vanished link is never reported as already merged.
   */
  async updateTicketLinkWithPrState(id: string, prState: string, options?: { expectedState: string | null }): Promise<PrStateWriteOutcome> {
    return this.txManager.run(async () => {
      const rows = await this.db.$queryRaw<Array<{ prState: string | null; ticketId: string; projectId: string }>>`
        SELECT l."prState", l."ticketId", t."projectId" FROM "TicketLink" l
        JOIN "Ticket" t ON t."id" = l."ticketId" WHERE l."id" = ${id} FOR UPDATE OF l`;
      if (rows.length === 0) return { result: 'not-found' as const, previousState: null };

      const { prState: previousState, ticketId, projectId } = rows[0];
      if (previousState === 'merged') return { result: 'already-merged' as const, previousState };
      if (options && previousState !== options.expectedState) return { result: 'state-changed' as const, previousState };

      const write = () => this.db.ticketLink.update({ where: { id }, data: { prState, prUpdatedAt: new Date() } });
      if (previousState === prState) await bookkeeping('vcs.pr-same-state', write);
      else {
        await write();
        await this.ticketEvents?.prStateChanged({ projectId, ticketId, prState });
      }
      return { result: 'updated' as const, previousState };
    });
  }

  /**
   * Perform the merged-PR auto-transition inside a transaction:
   * - Update ticket status to VERIFY_FIX
   * - Create a FIX_REPORT comment
   * - Log a VCS_PR_MERGED activity
   */
  async applyMergedPrTransition(input: MergedPrTransitionInput): Promise<boolean> {
    return this.txManager.run(async () => {
      // The conditional update takes the ticket row lock and rechecks eligibility against the
      // current version, not the ticket snapshot from before provider fetching.
      const changed = await this.db.ticket.updateMany({
        where: { id: input.ticketId, status: TicketStatus.IN_PROGRESS, deletedAt: null },
        data: { status: TicketStatus.VERIFY_FIX },
      });
      if (changed.count === 0) return false;

      const mergeAuthor = input.mergedBy ?? 'unknown';
      const mergeSha = input.mergeSha ?? 'unknown';
      const commentBody = `Merged PR: ${input.prUrl} by ${mergeAuthor} (${mergeSha})`;

      await this.db.comment.create({
        data: {
          ticketId: input.ticketId,
          body: commentBody,
          type: CommentType.FIX_REPORT,
          authorUserId: null,
          authorAgentId: null,
        },
      });

      const prInfo = `${input.externalRef || input.prUrl} by @${mergeAuthor}`;
      await this.db.ticketActivity.create({
        data: {
          ticketId: input.ticketId,
          action: ActivityType.VCS_PR_MERGED,
          fromStatus: TicketStatus.IN_PROGRESS,
          toStatus: TicketStatus.VERIFY_FIX,
          actorUserId: null,
          actorAgentId: null,
          newValue: prInfo,
        },
      });
      // The link write committed its own event earlier, so a board may have reloaded before this status.
      if (this.ticketEvents) {
        const ticket = await this.db.ticket.findFirst({ where: { id: input.ticketId }, select: { projectId: true } });
        if (ticket) await this.ticketEvents.prStateChanged({ projectId: ticket.projectId, ticketId: input.ticketId, prState: 'merged' });
      }
      return true;
    });
  }

  // ---------------------------------------------------------------------------
  // TicketLink upsert (used by VcsLinkExtractorService)
  // ---------------------------------------------------------------------------

  /**
   * Insert the link, or refresh the one already stored for (ticketId, url).
   * Answers the created link's id, or `null` when a link existed and only the
   * update branch ran: the extractor audits exactly the creation (Permissions P2 US-005).
   */
  async upsertTicketLink(
    ticketId: string,
    url: string,
    provider: string,
    linkType: string,
    externalRef?: string,
    createdAt?: Date,
  ): Promise<string | null> {
    const existing = await this.db.ticketLink.findFirst({ where: { ticketId, url } });

    if (existing) {
      await bookkeeping('vcs.link-refresh', () => this.db.ticketLink.upsert({
        where: { ticketId_url: { ticketId, url } },
        create: {
          ticketId,
          url,
          provider,
          linkType,
          externalRef: externalRef ?? null,
          ...(createdAt ? { createdAt } : {}),
        },
        update: {
          linkType,
          externalRef: externalRef ?? null,
        },
      }));
      return null;
    }

    const created = await this.db.ticketLink.create({
      data: {
        ticketId,
        url,
        provider,
        linkType,
        externalRef: externalRef ?? null,
        ...(createdAt ? { createdAt } : {}),
      },
      select: { id: true },
    });
    return created.id;
  }

  // ---------------------------------------------------------------------------
  // Outbox dedup (cross-instance push deduplication)
  // ---------------------------------------------------------------------------

  async findPendingOutboxEvents(query: OutboxDedupQuery): Promise<{ id: string }[]> {
    return this.db.outboxEvent.findMany({
      where: {
        projectId: query.projectId,
        type: query.eventType,
        eventId: query.eventId,
        status: { in: query.statuses },
        createdAt: { gte: query.since },
      },
      select: { id: true },
      take: 1,
    });
  }
}

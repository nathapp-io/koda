import { Injectable } from '@nestjs/common';
import { bookkeeping } from '../../action-context/audit-coverage';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import { PrismaService } from '@nathapp/nestjs-prisma';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { actorForeignKeys } from '../../auth/principal/actor-foreign-keys';
import { CommentType, TicketLinkSource } from '../../common/enums';
import { followedPr } from '../../vcs/followed-pr';
import { linkedPrNumber } from '../common/pr-url';
import { parseTicketRef } from '../../common/utils/ticket-ref.util';

/** Open links, then drafts, then closed ones, so that the closed ones never take the place of an open one. */
const FOLLOWED_ORDER = [{ prState: 'desc' }, { prUpdatedAt: 'asc' }] satisfies Prisma.TicketLinkOrderByWithRelationInput[];

export interface TicketRow { id: string; number: number; title: string; status: string; deletedAt: Date | null }
export interface LinkedTicket { ticketId: string; ref: string; title: string; status: string; notifiedEpoch: number | null }
export interface EffectJob {
  id: string; projectId: string; projectSlug: string; command: string; state: string; leaseEpoch: number;
  stateReason: string | null; escalationReason: string | null; requestedById: string;
  /** US-002: 'AGENT' when an agent requested the job; the ticket events of its effects then name the agent. */
  requestedByType?: 'USER' | 'AGENT';
  /** #849: set for a flow's step job, whose failure the flow reports itself. */
  flowId?: string | null;
}
export interface PrLinkJob {
  id: string; projectId: string; requestedById: string; requestedByType?: 'USER' | 'AGENT'; resultPrUrl: string | null;
  repo: { provider: 'github' | 'gitlab'; owner: string; name: string; host?: string };
}
export interface FleetPrLinkInput {
  ticketId: string; jobId: string; url: string; provider: string; prNumber: number; externalRef: string; now: Date;
}
export interface TicketJobRow {
  id: string; command: string; feature: string; state: string; stateReason: string | null; escalationReason: string | null;
  resultBranch: string | null; resultSha: string | null; resultPrUrl: string | null;
  costSpentUsd: string; costCarriedUsd: string; queuedAt: Date; finishedAt: Date | null;
  /** ticket-spec-step US-002: the repository the job ran on, and the thread it was dispatched from (null from the form). */
  repoId: string; threadId: string | null;
  /** #849: the flow whose step this job is; null for a job dispatched on its own. */
  flowId: string | null;
}
export interface RefreshRepo {
  id: string; projectId: string; provider: 'github' | 'gitlab'; owner: string; name: string; githubInstallationId: bigint | null;
  /** US-002: the host of the repo; the GitLab credential is read on it. */
  host?: string;
}
/** A fleet PR link to refresh; structurally a vcs TicketLinkData plus the job's repo. */
export interface RefreshableLink {
  id: string; ticketId: string; url: string; prNumber: number; prState: string | null; externalRef: string | null; source: string;
  ticket: { id: string; status: string; projectId: string; number: number; externalVcsId: string | null };
  repo: RefreshRepo;
}

/** #231: an open VCS PR already linked to a ticket targeted by a dispatch. */
export interface OpenVcsPrLink { ticketId: string; url: string }

/** Fleet C9 (spec §1-§3.2): every Prisma access of the fleet tickets module. Joins an open txManager.run. */
@Injectable()
export class PrismaFleetTicketsRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  async findProject(projectId: string): Promise<{ key: string; slug: string } | null> {
    return this.db.project.findUnique({ where: { id: projectId }, select: { key: true, slug: true } });
  }

  async findTicketsByNumbers(projectId: string, numbers: readonly number[]): Promise<TicketRow[]> {
    if (numbers.length === 0) return [];
    return this.db.ticket.findMany({
      where: { projectId, number: { in: [...numbers] } },
      select: { id: true, number: true, title: true, status: true, deletedAt: true },
    });
  }

  /** #231: open `vcs` PR links on the given tickets (a null prState counts as open). Caller joins this to refs. */
  async findOpenVcsPrLinks(ticketIds: readonly string[]): Promise<OpenVcsPrLink[]> {
    if (ticketIds.length === 0) return [];
    return this.db.ticketLink.findMany({
      where: {
        ticketId: { in: [...ticketIds] },
        linkType: 'pr',
        source: TicketLinkSource.VCS,
        OR: [{ prState: null }, { prState: { notIn: ['merged', 'closed'] } }],
      },
      select: { ticketId: true, url: true },
    });
  }

  /** `KEY-N` (case-insensitive, this project's key only) or a ticket id of this project; deleted tickets never resolve. */
  async findTicketByRef(projectId: string, projectKey: string, ref: string): Promise<{ id: string } | null> {
    const parsed = parseTicketRef(ref.trim().toUpperCase());
    if (parsed) {
      if (parsed.prefix !== projectKey) return null;
      return this.db.ticket.findFirst({ where: { projectId, number: parsed.number, deletedAt: null }, select: { id: true } });
    }
    return this.db.ticket.findFirst({ where: { id: ref, projectId, deletedAt: null }, select: { id: true } });
  }

  /**
   * Call inside the transaction that inserts the job. The row locks order it against "stop work": a stop that commits
   * first is seen by the start that follows the dispatch, and a stop that comes second finds the job and is refused.
   */
  async linkTickets(jobId: string, ticketIds: readonly string[]): Promise<void> {
    if (ticketIds.length === 0) return;
    await this.db.$queryRaw`SELECT "id" FROM "Ticket" WHERE "id" IN (${Prisma.join([...ticketIds])}) ORDER BY "id" FOR NO KEY UPDATE`;
    await this.db.fleetJobTicket.createMany({ data: ticketIds.map((ticketId) => ({ jobId, ticketId })), skipDuplicates: true });
  }

  async findTicketsForJob(jobId: string): Promise<LinkedTicket[]> {
    const rows = await this.db.fleetJobTicket.findMany({
      where: { jobId, ticket: { deletedAt: null } },
      select: {
        notifiedEpoch: true,
        ticket: { select: { id: true, number: true, title: true, status: true, project: { select: { key: true } } } },
      },
      orderBy: { ticket: { number: 'asc' } },
    });
    return rows.map((r) => ({
      ticketId: r.ticket.id,
      ref: `${r.ticket.project.key}-${r.ticket.number}`,
      title: r.ticket.title,
      status: r.ticket.status,
      notifiedEpoch: r.notifiedEpoch,
    }));
  }

  async findJobForEffects(jobId: string): Promise<EffectJob | null> {
    const r = await this.db.fleetJob.findUnique({
      where: { id: jobId },
      select: {
        id: true, projectId: true, command: true, state: true, leaseEpoch: true, stateReason: true, escalationReason: true,
        requestedById: true, requestedByType: true, flowId: true, project: { select: { slug: true } },
      },
    });
    if (!r) return null;
    const { project, ...rest } = r;
    return { ...rest, requestedByType: rest.requestedByType as 'USER' | 'AGENT', projectSlug: project.slug };
  }

  /** D453: true for exactly one caller per (job, ticket, epoch); a later epoch claims again. */
  async claimNotified(jobId: string, ticketId: string, epoch: number): Promise<boolean> {
    const { count } = await this.db.fleetJobTicket.updateMany({
      where: { jobId, ticketId, OR: [{ notifiedEpoch: null }, { notifiedEpoch: { lt: epoch } }] },
      data: { notifiedEpoch: epoch },
    });
    return count === 1;
  }

  /** Serialize first-ruling ticket selection/creation. Caller owns the ruling transaction. */
  async lockJobRow(jobId: string): Promise<void> {
    await this.db.$queryRaw`SELECT "id" FROM "FleetJob" WHERE "id" = ${jobId} FOR UPDATE`;
  }

  async findEligibleFinishTicket(jobId: string): Promise<{ ticketId: string } | null> {
    return this.db.fleetJobTicket.findFirst({
      where: { jobId, ticket: { deletedAt: null, status: { notIn: ['CLOSED', 'REJECTED'] } } },
      orderBy: [{ createdAt: 'asc' }, { ticketId: 'asc' }],
      select: { ticketId: true },
    });
  }

  async findJobForFinishTicket(jobId: string) {
    const row = await this.db.fleetJob.findUnique({
      where: { id: jobId },
      select: { id: true, projectId: true, feature: true, resultPrUrl: true,
        project: { select: { slug: true } }, repo: { select: { provider: true, owner: true, name: true, host: true } } },
    });
    return row ? { ...row, projectSlug: row.project.slug, repo: { ...row.repo, provider: row.repo.provider as 'github' | 'gitlab' } } : null;
  }

  async createRulingComment(ticketId: string, body: string, principal: KodaPrincipal): Promise<{ id: string }> {
    return this.db.comment.create({
      data: { ticketId, body, type: CommentType.RULING, ...actorForeignKeys(principal, 'authoredBy') },
      select: { id: true },
    });
  }

  async hasCommentBody(ticketId: string, body: string): Promise<boolean> {
    return !!await this.db.comment.findFirst({ where: { ticketId, body }, select: { id: true } });
  }

  async createSystemComment(ticketId: string, body: string, type: CommentType = CommentType.GENERAL): Promise<{ id: string }> {
    return this.db.comment.create({
      data: { ticketId, body, type, authorUserId: null, authorAgentId: null },
      select: { id: true },
    });
  }

  async findJobForPrLinks(jobId: string): Promise<PrLinkJob | null> {
    const r = await this.db.fleetJob.findUnique({
      where: { id: jobId },
      select: {
        id: true, projectId: true, requestedById: true, requestedByType: true, resultPrUrl: true,
        repo: { select: { provider: true, owner: true, name: true, host: true } },
      },
    });
    return r
      ? { ...r, requestedByType: r.requestedByType as 'USER' | 'AGENT', repo: { ...r.repo, provider: r.repo.provider as 'github' | 'gitlab' } }
      : null;
  }

  /**
   * D455: insert the fleet PR link, or point the existing (ticketId, url) link at this job
   * (a vcs link keeps source=vcs; plan P4: latest job wins). Answers the created row's id, or
   * `null` when the link already existed (Permissions P2 US-005: only a creation is audited).
   * Never writes prState on an existing row (M12; see vcs/pr-state-write-sites.spec.ts).
   * Call inside txManager.run.
   */
  async upsertFleetPrLink(input: FleetPrLinkInput): Promise<string | null> {
    const { ticketId, jobId, url, provider, prNumber, externalRef, now } = input;
    const [created] = await this.db.ticketLink.createManyAndReturn({
      data: [{ ticketId, url, provider, linkType: 'pr', source: TicketLinkSource.FLEET, jobId, prNumber, externalRef, prState: 'open', prUpdatedAt: now }],
      skipDuplicates: true,
      select: { id: true },
    });
    if (created) return created.id;
    await bookkeeping('fleet.pr-link-job', () => this.db.ticketLink.updateMany({ where: { ticketId, url }, data: { jobId } }));
    return null;
  }

  async findJobsForTicket(ticketId: string, limit: number): Promise<TicketJobRow[]> {
    const rows = await this.db.fleetJob.findMany({
      where: { tickets: { some: { ticketId } } },
      orderBy: { queuedAt: 'desc' },
      take: limit,
      select: {
        id: true, command: true, feature: true, state: true, stateReason: true, escalationReason: true,
        resultBranch: true, resultSha: true, resultPrUrl: true, costSpentUsd: true, costCarriedUsd: true,
        queuedAt: true, finishedAt: true,
        // ticket-spec-step US-002: the page tells a thread's handoff from a Dispatch-form job by these two.
        repoId: true, threadId: true, flowId: true,
      },
    });
    return rows.map((r) => ({ ...r, costSpentUsd: r.costSpentUsd.toString(), costCarriedUsd: r.costCarriedUsd.toString() }));
  }

  /** D459: the join row plus that job's fleet links on that ticket. Call inside txManager.run. */
  async unlink(jobId: string, ticketId: string): Promise<boolean> {
    const { count } = await this.db.fleetJobTicket.deleteMany({ where: { jobId, ticketId } });
    if (count === 0) return false;
    await this.db.ticketLink.deleteMany({ where: { ticketId, jobId, source: TicketLinkSource.FLEET } });
    return true;
  }

  /**
   * D456: open PR links of live tickets with their repository, least recently refreshed first (plan P5): the links
   * of fleet jobs, and (#849) the ones a person, an agent or the VCS path added for a connected repository.
   */
  async findRefreshableFleetLinks(limit: number): Promise<RefreshableLink[]> {
    return [...await this.findJobPrLinks(limit), ...await this.findLinkedRepoPrLinks(limit)];
  }

  private async findLinkedRepoPrLinks(limit: number): Promise<RefreshableLink[]> {
    const repo = { select: { id: true, projectId: true, provider: true, owner: true, name: true, githubInstallationId: true, host: true } } as const;
    const rows = await this.db.ticketLink.findMany({
      where: {
        source: TicketLinkSource.VCS, linkType: 'pr', prNumber: { not: null }, ...followedPr(new Date()),
        ticket: { deletedAt: null, project: { fleetRepos: { some: {} } } },
      },
      select: {
        id: true, ticketId: true, url: true, prNumber: true, prState: true, externalRef: true, source: true,
        ticket: { select: {
          id: true, status: true, projectId: true, number: true, externalVcsId: true, project: { select: { fleetRepos: repo } },
        } },
      },
      orderBy: FOLLOWED_ORDER,
      take: limit,
    });
    return rows.flatMap(({ ticket: { project, ...ticket }, prNumber, ...rest }) => {
      const match = project.fleetRepos
        .map((row) => ({ ...row, provider: row.provider as 'github' | 'gitlab' }))
        .find((row) => linkedPrNumber(row, rest.url) === prNumber);
      return match && prNumber !== null ? [{ ...rest, prNumber, ticket, repo: match }] : [];
    });
  }

  private async findJobPrLinks(limit: number): Promise<RefreshableLink[]> {
    const rows = await this.db.ticketLink.findMany({
      where: {
        source: TicketLinkSource.FLEET, jobId: { not: null }, prNumber: { not: null },
        ...followedPr(new Date()), ticket: { deletedAt: null },
      },
      select: {
        id: true, ticketId: true, url: true, prNumber: true, prState: true, externalRef: true, source: true,
        ticket: { select: { id: true, status: true, projectId: true, number: true, externalVcsId: true } },
        job: { select: { repo: { select: { id: true, projectId: true, provider: true, owner: true, name: true, githubInstallationId: true, host: true } } } },
      },
      orderBy: FOLLOWED_ORDER,
      take: limit,
    });
    return rows.flatMap(({ job, prNumber, ...rest }) =>
      job && prNumber !== null ? [{ ...rest, prNumber, repo: { ...job.repo, provider: job.repo.provider as 'github' | 'gitlab' } }] : []);
  }
}

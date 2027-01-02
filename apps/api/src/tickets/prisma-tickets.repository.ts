import { isRecordNotFound } from '../common/utils/prisma-errors';
import { Injectable } from '@nestjs/common';
import { PrismaService, Paginate } from '@nathapp/nestjs-prisma';
import { PrismaClient, Prisma } from '../generated/prisma/client';
import { Page, resolvePageOption, type IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';
import { parseTicketRef } from '../common/utils/ticket-ref.util';
import { lockProjectAgents } from '../common/utils/advisory-lock';
import { agentHasProjectAccess } from '../permissions/membership.queries';
import { TicketLinkSource, TicketStatus } from '../common/enums';
import { REVIEW_FEATURE_PREFIX } from '../fleet/common/review-jobs';
import { LIVE_FLOW_STATES } from '../fleet/flows/flow-states';
import { ACTIVE_STATES } from '../fleet/jobs/job-state';
import type { WorkFacts, WorkFlow, WorkJob } from './ticket-work';
import type {
  ITicketRepository,
  TicketProject,
  TicketDomain,
  TicketListFilters,
  TicketRefRecord,
  CreateTicketData,
  UpdateTicketData,
  AssignTicketData,
} from './domain/ticket.domain';

// ---------------------------------------------------------------------------
// Local row types — what Prisma actually returns for queries with includes
// ---------------------------------------------------------------------------

type PrismaTicketLinkRow = {
  id: string;
  ticketId: string;
  url: string;
  provider: string;
  externalRef: string | null;
  prState: string | null;
  prNumber: number | null;
  prUpdatedAt: Date | null;
  linkType: string;
  source: string;
  jobId: string | null;
  createdAt: Date;
};

type PrismaTicketLabelRow = {
  ticketId: string;
  labelId: string;
  label: {
    id: string;
    name: string;
    color: string;
    projectId: string;
  };
};

type PrismaTicketRow = {
  id: string;
  projectId: string;
  number: number;
  type: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  assignedToUserId: string | null;
  assignedToAgentId: string | null;
  createdByUserId: string | null;
  createdByAgentId: string | null;
  gitRefVersion: string | null;
  gitRefFile: string | null;
  gitRefLine: number | null;
  externalVcsId: string | null;
  externalVcsRepo: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  labels?: PrismaTicketLabelRow[];
  links?: PrismaTicketLinkRow[];
  assignedToUser?: { id: string; name: string | null; email: string } | null;
  assignedToAgent?: { id: string; name: string } | null;
}

/** One include for every ticket read, so every response carries labels, links and the assignee. */
const TICKET_INCLUDE = {
  labels: { include: { label: true } },
  links: true,
  assignedToUser: { select: { id: true, name: true, email: true } },
  assignedToAgent: { select: { id: true, name: true } },
} as const;

/** The statuses no work is left in. */
const FINISHED = [TicketStatus.CLOSED, TicketStatus.REJECTED] as const;

@Injectable()
export class PrismaTicketsRepository implements ITicketRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  private toDomain(row: PrismaTicketRow): TicketDomain {
    return {
      id: row.id,
      projectId: row.projectId,
      number: row.number,
      type: row.type,
      title: row.title,
      description: row.description,
      status: row.status,
      priority: row.priority,
      assignedToUserId: row.assignedToUserId,
      assignedToAgentId: row.assignedToAgentId,
      createdByUserId: row.createdByUserId,
      createdByAgentId: row.createdByAgentId,
      gitRefVersion: row.gitRefVersion,
      gitRefFile: row.gitRefFile,
      gitRefLine: row.gitRefLine,
      // US-005 (repo issue import): the auto-PR chooses the ticket's repository from this id.
      externalVcsId: row.externalVcsId ?? null,
      // B3: ... and from this identity, which tells two repositories with the same owner/name apart.
      externalVcsRepo: row.externalVcsRepo ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      deletedAt: row.deletedAt,
      labels: row.labels?.map((tl) => ({
        label: {
          id: tl.label.id,
          projectId: tl.label.projectId,
          name: tl.label.name,
          color: tl.label.color,
        },
      })),
      links: row.links?.map((l) => ({
        id: l.id,
        ticketId: l.ticketId,
        url: l.url,
        provider: l.provider,
        externalRef: l.externalRef,
        linkType: l.linkType,
        source: l.source,
        jobId: l.jobId,
        prNumber: l.prNumber,
        prState: l.prState,
        prUpdatedAt: l.prUpdatedAt,
        createdAt: l.createdAt,
      })),
      assignee: row.assignedToUser
        ? { kind: 'user', id: row.assignedToUser.id, name: row.assignedToUser.name ?? row.assignedToUser.email }
        : row.assignedToAgent
          ? { kind: 'agent', id: row.assignedToAgent.id, name: row.assignedToAgent.name }
          : null,
    };
  }

  async findLatestStatusChangeActor(
    ticketId: string,
    toStatus: TicketStatus,
  ): Promise<{ type: 'USER' | 'AGENT'; id: string } | null> {
    const activity = await this.db.ticketActivity.findFirst({
      where: { ticketId, action: 'STATUS_CHANGE', toStatus },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { actorAgentId: true, actorUserId: true },
    });
    if (!activity) return null;
    if (activity.actorAgentId) return { type: 'AGENT', id: activity.actorAgentId };
    if (activity.actorUserId) return { type: 'USER', id: activity.actorUserId };
    return null;
  }

  async findProjectBySlug(slug: string): Promise<TicketProject | null> {
    return this.db.project.findUnique({
      where: { slug },
      select: {
        id: true,
        slug: true,
        key: true,
        gitRemoteUrl: true,
        autoIndexOnClose: true,
        deletedAt: true,
      },
    });
  }

  async findLastTicketInProject(projectId: string): Promise<{ number: number } | null> {
    return this.db.ticket.findFirst({
      where: { projectId },
      orderBy: { number: 'desc' },
      select: { number: true },
    });
  }

  async createTicket(data: CreateTicketData): Promise<TicketDomain> {
    const row = await this.db.ticket.create({ data, include: TICKET_INCLUDE });
    return this.toDomain(row);
  }

  /** One page over two ordered lists, open tickets and then finished ones, as if they were one. */
  private async findOpenFirst(where: Prisma.TicketWhereInput, page: IPageOption): Promise<IPageResult<TicketDomain>> {
    const { skip, take } = resolvePageOption(page);
    const open: Prisma.TicketWhereInput = { AND: [where, { status: { notIn: [...FINISHED] } }] };
    const finished: Prisma.TicketWhereInput = { AND: [where, { status: { in: [...FINISHED] } }] };
    const [openCount, finishedCount] = await Promise.all([this.db.ticket.count({ where: open }), this.db.ticket.count({ where: finished })]);
    const rowsOf = (list: Prisma.TicketWhereInput, from: number, count: number): Promise<PrismaTicketRow[]> =>
      this.db.ticket.findMany({ where: list, orderBy: { number: 'desc' }, include: TICKET_INCLUDE, skip: from, take: count });

    const openRows = skip < openCount ? await rowsOf(open, skip, take) : [];
    const left = take - openRows.length;
    const finishedRows = left > 0 ? await rowsOf(finished, Math.max(0, skip - openCount), left) : [];
    return new Page(page, openCount + finishedCount, [...openRows, ...finishedRows].map((row) => this.toDomain(row)));
  }

  async findTicketPage(filters: TicketListFilters, page: IPageOption): Promise<IPageResult<TicketDomain>> {
    const where: Prisma.TicketWhereInput = {
      projectId: filters.projectId,
      deletedAt: null,
      ...(filters.status && { status: filters.status }),
      ...(filters.type && { type: filters.type }),
      ...(filters.priority && { priority: filters.priority }),
      ...(filters.unassigned
        ? { assignedToUserId: null, assignedToAgentId: null }
        : {
            ...(filters.assignedToUserId && { assignedToUserId: filters.assignedToUserId }),
            ...(filters.assignedToAgentId && { assignedToAgentId: filters.assignedToAgentId }),
          }),
    };

    // S5b US-003 1b-R3: the koda tool search and the REST `search` query. `contains` on Postgres is an ILIKE over
    // the whole column, so no index can serve it — the page size bounds the scan.
    if (filters.titleContains) where.title = { contains: filters.titleContains, mode: 'insensitive' };

    if (filters.order === 'open_first') return this.findOpenFirst(where, page);

    // `number` is unique per project, so it is a total order for offset paging.
    const rows = await Paginate(this.db.ticket, page, {
      where,
      orderBy: { number: 'asc' },
      include: TICKET_INCLUDE,
    });
    return rows.remap((row: PrismaTicketRow) => this.toDomain(row));
  }

  async findTicketByProjectAndNumber(
    projectId: string,
    number: number,
  ): Promise<TicketDomain | null> {
    const row = await this.db.ticket.findUnique({
      where: { projectId_number: { projectId, number } },
      include: TICKET_INCLUDE,
    });
    return row ? this.toDomain(row) : null;
  }

  async findTicketById(id: string): Promise<TicketDomain | null> {
    const row = await this.db.ticket.findUnique({
      where: { id },
      include: TICKET_INCLUDE,
    });
    return row ? this.toDomain(row) : null;
  }

  private async updateActive(id: string, data: Prisma.TicketUncheckedUpdateInput): Promise<TicketDomain | null> {
    try {
      const row = await this.db.ticket.update({ where: { id, deletedAt: null }, data, include: TICKET_INCLUDE });
      return this.toDomain(row);
    } catch (error) {
      if (isRecordNotFound(error)) return null;
      throw error;
    }
  }

  updateTicket(id: string, data: UpdateTicketData): Promise<TicketDomain | null> {
    return this.updateActive(id, data);
  }

  assignTicket(id: string, data: AssignTicketData): Promise<TicketDomain | null> {
    return this.updateActive(id, data);
  }

  softDeleteTicket(id: string): Promise<TicketDomain | null> {
    return this.updateActive(id, { deletedAt: new Date() });
  }

  async findUserById(id: string): Promise<{ id: string; disabled: boolean } | null> {
    return this.db.user.findUnique({ where: { id }, select: { id: true, disabled: true } });
  }

  async findAgentById(id: string): Promise<{ id: string; status: string } | null> {
    return this.db.agent.findUnique({ where: { id }, select: { id: true, status: true } });
  }

  /**
   * S4c US-004: read under the project's roster lock so the answer cannot flip
   * between the check and the assignment write.
   *
   * Permissions P1b US-003: the roster row is one source among the agent's access sources, so a
   * PROJECT-scope (`projectId`-null included) binding of the agent also puts it on the project.
   */
  async isAgentOnProjectRoster(projectId: string, agentId: string): Promise<boolean> {
    return agentHasProjectAccess(this.db, agentId, projectId);
  }

  /** S4c US-004: the same lock an agent-binding removal takes (`MembershipService.removeBinding`). */
  async lockProjectAgents(projectId: string): Promise<void> {
    await lockProjectAgents(this.db, projectId);
  }

  /**
   * S5b US-005: one read for many refs. The project scope and `deletedAt: null` are what make a
   * foreign or deleted ticket miss instead of answering a ref the caller may not name, and the ref
   * itself comes from the joined project key — the same `KEY-N` the ticket responses carry.
   */
  async findTicketRefs(projectId: string, ids: string[]): Promise<TicketRefRecord[]> {
    if (ids.length === 0) return [];
    const rows = await this.db.ticket.findMany({
      where: { projectId, id: { in: ids }, deletedAt: null },
      select: { id: true, number: true, project: { select: { key: true } } },
    });
    return rows.map((row) => ({ id: row.id, ref: `${row.project.key}-${row.number}` }));
  }

  async findTicketByRefRaw(projectSlug: string, ref: string): Promise<TicketDomain | null> {
    const project = await this.db.project.findUnique({
      where: { slug: projectSlug },
      select: { id: true, key: true },
    });

    if (!project) return null;

    // H5: transitions resolve through the same scoped predicate as reads —
    // cross-project CUIDs, foreign KEY prefixes and soft-deleted tickets all
    // miss (deletedAt: null is applied by findTicketScoped by default).
    return this.findTicketScoped(project.id, project.key, ref);
  }

  async findTicketScoped(
    projectId: string,
    projectKey: string,
    ref: string,
    opts: { includeDeleted?: boolean } = {},
  ): Promise<TicketDomain | null> {
    const match = parseTicketRef(ref);

    if (match) {
      // H5: a foreign KEY prefix never resolves locally, even when the
      // project happens to own the same ticket number.
      if (match.prefix !== projectKey) return null;

      const row = await this.db.ticket.findUnique({
        where: { projectId_number: { projectId, number: match.number } },
        include: TICKET_INCLUDE,
      });
      return row && (opts.includeDeleted || !row.deletedAt) ? this.toDomain(row) : null;
    }

    // H5: CUID refs are constrained to the caller's project — a valid CUID
    // belonging to another project must not resolve.
    const row = await this.db.ticket.findFirst({
      where: { id: ref, projectId },
      include: TICKET_INCLUDE,
    });
    return row && (opts.includeDeleted || !row.deletedAt) ? this.toDomain(row) : null;
  }

  // Extra method used by ticket-transitions for full ticket with comments for RAG indexing
  async findTicketWithComments(id: string): Promise<(TicketDomain & { comments: { type: string; body: string }[] }) | null> {
    return this.db.ticket.findUnique({
      where: { id },
      include: { comments: { where: { deletedAt: null } } },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;
  }

  // Transition-specific write methods (used inside txManager.run())

  // M3: conditional status write — only updates when the row still holds
  // `from`. Returns the fresh domain row, or null when 0 rows matched
  // (another writer transitioned the ticket between read and write).
  // Final-review hardening: `deletedAt: null` excludes soft-deleted rows, so a
  // ticket deleted between the pre-read and this write can no longer be
  // transitioned (callers' pre-reads already filter deleted tickets).
  async updateTicketStatusIf(id: string, from: string, to: string): Promise<TicketDomain | null> {
    const rows = await this.db.ticket.updateMany({
      where: { id, status: from, deletedAt: null },
      data: { status: to },
    });
    if (rows.count === 0) return null;
    const row = await this.db.ticket.findUnique({ where: { id }, include: TICKET_INCLUDE });
    return row ? this.toDomain(row) : null;
  }

  async createComment(data: {
    ticketId: string;
    body: string;
    type: string;
    authorUserId: string | null;
    authorAgentId: string | null;
  }): Promise<{ id: string; ticketId: string; body: string; type: string; authorUserId: string | null; authorAgentId: string | null; createdAt: Date; updatedAt: Date }> {
    return this.db.comment.create({ data });
  }

  async createTicketActivity(data: {
    ticketId: string;
    action: string;
    fromStatus?: string;
    toStatus?: string;
    actorUserId?: string | null;
    actorAgentId?: string | null;
  }): Promise<{ id: string; ticketId: string; action: string; fromStatus: string | null; toStatus: string | null; actorUserId: string | null; actorAgentId: string | null; createdAt: Date }> {
    return this.db.ticketActivity.create({ data });
  }

  async createTicketLink(data: {
    ticketId: string;
    url: string;
    provider: string;
    externalRef: string;
    linkType: string;
    prNumber?: number | null;
    prState?: string | null;
    prUpdatedAt?: Date | null;
  }): Promise<{ id: string }> {
    return this.db.ticketLink.create({ data });
  }

  async findLiveWork(ticketId: string): Promise<{ kind: 'job' | 'flow'; id: string } | null> {
    const facts = (await this.findWorkFacts([ticketId])).get(ticketId);
    if (facts?.flow?.live) return { kind: 'flow', id: facts.flow.id };
    return facts?.job?.active ? { kind: 'job', id: facts.job.id } : null;
  }

  async findWorkFacts(ticketIds: readonly string[]): Promise<Map<string, Omit<WorkFacts, 'mergedAt' | 'openPr'>>> {
    if (ticketIds.length === 0) return new Map();
    const ids = Prisma.join([...ticketIds]);
    const active = Prisma.join([...ACTIVE_STATES]);
    const live = Prisma.join([...LIVE_FLOW_STATES]);
    const [jobs, flows, stops] = await Promise.all([
      // REVIEW and FIX name a pull request, never a ticket, so they are found through the ticket's PR links. A review
      // that ended says nothing about the work; a fix that ended does.
      this.db.$queryRaw<Array<WorkJob & { ticketId: string }>>`
        WITH linked AS (
          SELECT jt."ticketId", jt."jobId" FROM "FleetJobTicket" jt WHERE jt."ticketId" IN (${ids})
          UNION
          SELECT l."ticketId", pj."id" FROM "TicketLink" l
          JOIN "Ticket" t ON t."id" = l."ticketId"
          JOIN "FleetRepo" r ON r."projectId" = t."projectId" AND starts_with(l."url", r."host" || '/')
            AND l."externalRef" = r."owner" || '/' || r."name" || '#' || l."prNumber"
          JOIN "FleetJob" pj ON pj."repoId" = r."id" AND pj."feature" = ${REVIEW_FEATURE_PREFIX} || l."prNumber"
            AND (pj."command" = 'FIX' OR (pj."command" = 'REVIEW' AND pj."state" IN (${active})))
          WHERE l."ticketId" IN (${ids}) AND l."linkType" = 'pr'
        )
        SELECT DISTINCT ON (linked."ticketId") linked."ticketId", j."id", j."command", j."state",
          j."state" IN (${active}) AS "active", COALESCE(j."finishedAt", j."startedAt", j."queuedAt") AS "at",
          j."attentionDismissedAt" AS "dismissedAt"
        FROM linked JOIN "FleetJob" j ON j."id" = linked."jobId"
        ORDER BY linked."ticketId", (j."state" IN (${active})) DESC, j."queuedAt" DESC, j."id" DESC`,
      this.db.$queryRaw<Array<WorkFlow & { ticketId: string }>>`
        SELECT DISTINCT ON (ft."ticketId") ft."ticketId", f."id", f."state", f."state" IN (${live}) AS "live",
          f."stopReason", ff."state" AS "featureState", ff."currentStep" AS "step",
          CASE WHEN jsonb_typeof(ff."questions") = 'array' THEN jsonb_array_length(ff."questions") ELSE 0 END AS "questions",
          COALESCE(f."endedAt", f."updatedAt") AS "at"
        FROM "FleetFlowFeatureTicket" ft
        JOIN "FleetFlowFeature" ff ON ff."id" = ft."featureId" JOIN "FleetFlow" f ON f."id" = ff."flowId"
        WHERE ft."ticketId" IN (${ids})
        ORDER BY ft."ticketId", (f."state" IN (${live})) DESC, f."createdAt" DESC, f."id" DESC,
          (ff."state" IN ('READY', 'MERGED')), (ff."state" = 'PENDING'), ff."position"`,
      this.db.$queryRaw<Array<{ ticketId: string; stoppedAt: Date }>>`
        SELECT "ticketId", max("createdAt") AS "stoppedAt" FROM "TicketActivity"
        WHERE "ticketId" IN (${ids}) AND (("fromStatus" = ${TicketStatus.IN_PROGRESS} AND "toStatus" = ${TicketStatus.VERIFIED})
          OR ("fromStatus" = ${TicketStatus.VERIFY_FIX} AND "toStatus" = ${TicketStatus.IN_PROGRESS}))
        GROUP BY "ticketId"`,
    ]);
    const jobOf = new Map(jobs.map(({ ticketId, ...job }) => [ticketId, job]));
    const flowOf = new Map(flows.map(({ ticketId, ...flow }) => [ticketId, flow]));
    const stopOf = new Map(stops.map(({ ticketId, stoppedAt }) => [ticketId, stoppedAt]));
    return new Map([...new Set([...jobOf.keys(), ...flowOf.keys()])].map((id) => [
      id, { job: jobOf.get(id) ?? null, flow: flowOf.get(id) ?? null, stoppedAt: stopOf.get(id) ?? null },
    ]));
  }

  async hasFleetOwnership(ticketId: string): Promise<boolean> {
    const [fleetPr, activeJob] = await Promise.all([
      this.db.ticketLink.count({
        where: { ticketId, linkType: 'pr', source: TicketLinkSource.FLEET },
      }),
      this.db.fleetJobTicket.count({
        where: { ticketId, job: { state: { in: [...ACTIVE_STATES] } } },
      }),
    ]);
    return fleetPr > 0 || activeJob > 0;
  }

  /**
   * US-006: one count over every `pr` link of the ticket, whatever its source. The classic auto-PR
   * asks this before calling a provider, so no retry can open a second PR for the same ticket.
   */
  async hasPrLink(ticketId: string): Promise<boolean> {
    const count = await this.db.ticketLink.count({ where: { ticketId, linkType: 'pr' } });
    return count > 0;
  }
}

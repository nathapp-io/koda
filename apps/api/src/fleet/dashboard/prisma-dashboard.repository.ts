import { Injectable } from '@nestjs/common';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { FleetJobKind, FleetJobState } from '../../common/enums';
import type { BashMode } from '../common/protocol';
import type { ThreadAction, ThreadBackend, ThreadMode } from '../common/thread-jobs';
import { type ActiveJobRef, agentInputOf, type FleetJobPrRulings, type FleetJobStory } from '../jobs/domain/fleet-job.domain';
import { jobFeatureFor, readableThreadWhere } from '../common/readable-thread';
import { ACTIVE_STATES, RUNNER_HELD_STATES, TERMINAL_STATES } from '../jobs/job-state';
import type { DashboardJobRow, DashboardQueuedJobRow, DashboardRecentRow, DashboardScope, DashboardThreadTurn, IgnoredCancel, JobLeftover, PendingSummary } from './dashboard.types';
import type { IDashboardRepository, RawRunnerRow } from './domain/dashboard.domain';

const JOB_SELECT = {
  id: true, projectId: true, repoId: true, feature: true, command: true, state: true, runnerId: true, currentStoryId: true, currentPhase: true,
  stories: true, storiesTruncated: true, costSpentUsd: true, maxCostUsd: true, queuedAt: true, assignedAt: true, startedAt: true,
  lastHeartbeatAt: true, profiles: true, selectorLabels: true, pinnedRunnerId: true, bashMode: true,
  project: { select: { slug: true, deletedAt: true } },
  repo: { select: { owner: true, name: true, provider: true } },
} satisfies Prisma.FleetJobSelect;

const titleFor = (viewerId: string) => ({ where: readableThreadWhere(viewerId), select: { title: true } });
const activeSelect = (viewerId: string) => ({ ...JOB_SELECT, thread: titleFor(viewerId) }) satisfies Prisma.FleetJobSelect;

/**
 * US-002 (#425): the queued window also reads a THREAD job's turn, so the dry-run can judge the job the way
 * placement does (backend, action, kind and mode). #745: it also reads what the explore and ruling rules judge.
 */
const QUEUED_SELECT = {
  ...JOB_SELECT,
  agentInput: true, flowId: true, flowStep: true, prRulings: true,
  threadTurn: { select: {
    action: true, backend: true, mode: true, initialMessageId: true,
    // #746: a removed worktree is history, as in `findThreadAssign`.
    thread: { select: { kind: true, _count: { select: { worktrees: { where: { removedAt: null } } } } } },
  } },
} satisfies Prisma.FleetJobSelect;

const RECENT_SELECT = {
  id: true, feature: true, command: true, state: true, stateReason: true, costSpentUsd: true, startedAt: true, finishedAt: true, resultPrUrl: true,
  project: { select: { slug: true } },
  repo: { select: { owner: true, name: true } },
  runner: { select: { name: true } },
} satisfies Prisma.FleetJobSelect;
const recentSelect = (viewerId: string) => ({ ...RECENT_SELECT, thread: titleFor(viewerId) }) satisfies Prisma.FleetJobSelect;

/** The queued window reads no title: only the dry-run sees those rows. */
type JobSelected = Prisma.FleetJobGetPayload<{ select: typeof JOB_SELECT }> & { thread?: { title: string } | null };
type QueuedSelected = Prisma.FleetJobGetPayload<{ select: typeof QUEUED_SELECT }>;
type RecentSelected = Prisma.FleetJobGetPayload<{ select: ReturnType<typeof recentSelect> }>;

const toJobRow = (r: JobSelected): DashboardJobRow => ({
  id: r.id, projectId: r.projectId, projectSlug: r.project.slug, projectDeleted: r.project.deletedAt !== null,
  repoId: r.repoId, repoOwner: r.repo.owner, repoName: r.repo.name, provider: r.repo.provider as DashboardJobRow['provider'],
  feature: jobFeatureFor(r, Boolean(r.thread)), threadTitle: r.thread?.title ?? null, command: r.command as FleetJobKind, state: r.state as FleetJobState, runnerId: r.runnerId,
  currentStoryId: r.currentStoryId, currentPhase: r.currentPhase, stories: r.stories as unknown as FleetJobStory[] | null,
  storiesTruncated: r.storiesTruncated, costSpentUsd: r.costSpentUsd.toString(), maxCostUsd: r.maxCostUsd.toString(),
  queuedAt: r.queuedAt, assignedAt: r.assignedAt, startedAt: r.startedAt, lastHeartbeatAt: r.lastHeartbeatAt,
  profiles: r.profiles, selectorLabels: r.selectorLabels, pinnedRunnerId: r.pinnedRunnerId, bashMode: r.bashMode as BashMode,
});

/**
 * US-002 (#425): the turn as placement reads it. The kind mapping is the one `findThreadAssign` uses: the API
 * always names the thread's kind, and a row that says something else (or nothing) is a REPO thread.
 */
const toThreadTurn = (turn: NonNullable<QueuedSelected['threadTurn']>, imageLeads: ReadonlySet<string>): DashboardThreadTurn => ({
  backend: turn.backend as unknown as ThreadBackend,
  action: turn.action as ThreadAction,
  kind: turn.thread.kind === 'WORKSPACE' ? 'WORKSPACE' : turn.thread.kind === 'PROJECT' ? 'PROJECT' : 'REPO',
  mode: (turn.mode || 'read') as ThreadMode,
  images: turn.initialMessageId !== null && imageLeads.has(turn.initialMessageId),
  worktreeCount: turn.thread._count.worktrees,
});

const toQueuedJobRow = (r: QueuedSelected, imageLeads: ReadonlySet<string>): DashboardQueuedJobRow => ({
  ...toJobRow(r),
  // No viewer here, and the attention items name the job by it: only a workspace thread is one person's alone.
  feature: jobFeatureFor(r, r.threadTurn !== null && r.threadTurn?.thread.kind !== 'WORKSPACE'),
  agentInput: agentInputOf(r.agentInput), flowId: r.flowId, flowStep: r.flowStep,
  prRulings: r.prRulings as unknown as FleetJobPrRulings | null,
  ...(r.command === 'THREAD' && r.threadTurn ? { threadTurn: toThreadTurn(r.threadTurn, imageLeads) } : {}),
});

const toRecentRow = (r: RecentSelected): DashboardRecentRow => ({
  id: r.id, projectSlug: r.project.slug, repoOwner: r.repo.owner, repoName: r.repo.name, feature: jobFeatureFor(r, Boolean(r.thread)),
  threadTitle: r.thread?.title ?? null, command: r.command as FleetJobKind, state: r.state as FleetJobState, stateReason: r.stateReason, runnerName: r.runner?.name ?? null,
  costSpentUsd: r.costSpentUsd.toString(), startedAt: r.startedAt, finishedAt: r.finishedAt as Date, resultPrUrl: r.resultPrUrl,
});

/** Scoped reads never show a soft-deleted project (spec §1.1). */
const scopeWhere = (scope: DashboardScope): Prisma.FleetJobWhereInput => ({
  project: { deletedAt: null },
  ...(scope.kind === 'project' ? { projectId: scope.projectId } : {}),
});

/** One row of the leftover read: a report entry joined to the job it names (`findLeftovers`). */
interface LeftoverRow {
  runnerId: string;
  runnerName: string;
  jobId: string;
  feature: string;
  projectId: string;
  projectSlug: string;
  processes: number;
  programs: string[];
  finishedAt: Date;
}

/** S2b (c) spec §1.3 (D402): the dashboard's own non-locking reads. */
@Injectable()
export class PrismaDashboardRepository implements IDashboardRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  async findRunners(): Promise<RawRunnerRow[]> {
    return this.db.runner.findMany({
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: {
        id: true, name: true, os: true, arch: true, labels: true, enabled: true, lastSeenAt: true, capacity: true,
        daemonVersion: true, capabilities: true, protocolVersion: true, threadCapacity: true,
      },
    });
  }

  async findHeldRefs(): Promise<ActiveJobRef[]> {
    const rows = await this.db.fleetJob.findMany({
      where: { state: { in: [...RUNNER_HELD_STATES] }, runnerId: { not: null } },
      orderBy: { id: 'asc' },
      select: { runnerId: true, repoId: true, command: true, projectId: true, bashMode: true },
    });
    return rows.map((r) => ({ runnerId: r.runnerId as string, repoId: r.repoId, command: r.command, projectId: r.projectId, bashMode: r.bashMode }));
  }

  /** US-002: an ignored cancel is still held (ASSIGNED or RUNNING) by a runner long after the request. Oldest first. */
  async findIgnoredCancels(before: Date): Promise<IgnoredCancel[]> {
    const rows = await this.db.fleetJob.findMany({
      where: {
        state: { in: [FleetJobState.ASSIGNED, FleetJobState.RUNNING] },
        runnerId: { not: null },
        cancelRequestedAt: { not: null, lt: before },
      },
      orderBy: [{ cancelRequestedAt: 'asc' }, { id: 'asc' }],
      select: { id: true, runnerId: true, cancelRequestedAt: true },
    });
    return rows.map((r) => ({ jobId: r.id, runnerId: r.runnerId as string, cancelRequestedAt: r.cancelRequestedAt as Date }));
  }

  async findActiveJobs(scope: DashboardScope, limit: number, viewerId: string): Promise<DashboardJobRow[]> {
    const rows = await this.db.fleetJob.findMany({
      where: { state: { in: [...ACTIVE_STATES] }, ...scopeWhere(scope) },
      orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }], take: limit, select: activeSelect(viewerId),
    });
    return rows.map(toJobRow);
  }

  async findQueuedWindow(limit: number): Promise<DashboardQueuedJobRow[]> {
    const rows = await this.db.fleetJob.findMany({
      where: { state: FleetJobState.QUEUED },
      orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }], take: limit, select: QUEUED_SELECT,
    });
    const imageLeads = await this.findImageLeads(rows.flatMap((r) => r.threadTurn?.initialMessageId ?? []));
    return rows.map((r) => toQueuedJobRow(r, imageLeads));
  }

  /**
   * #746: the turns' initial messages whose batch carries an image. A batch is the lead and the messages joined to it
   * (`batchLeadId`), as `findThreadAssign` builds it. One read for the whole window, and none when no turn waits.
   */
  private async findImageLeads(leadIds: readonly string[]): Promise<ReadonlySet<string>> {
    if (leadIds.length === 0) return new Set();
    const rows = await this.db.chatMessage.findMany({
      where: { OR: [{ id: { in: [...leadIds] } }, { batchLeadId: { in: [...leadIds] } }], images: { some: {} } },
      select: { id: true, batchLeadId: true },
    });
    return new Set(rows.flatMap((r) => (r.batchLeadId === null ? [r.id] : [r.id, r.batchLeadId])));
  }

  async findRecentJobs(scope: DashboardScope, finishedSince: Date, limit: number, viewerId: string): Promise<DashboardRecentRow[]> {
    const rows = await this.db.fleetJob.findMany({
      where: { state: { in: [...TERMINAL_STATES] }, finishedAt: { gte: finishedSince }, ...scopeWhere(scope) },
      orderBy: [{ finishedAt: 'desc' }, { id: 'asc' }], take: limit, select: recentSelect(viewerId),
    });
    return rows.map(toRecentRow);
  }

  async countActiveByState(scope: DashboardScope): Promise<Map<string, number>> {
    const groups = await this.db.fleetJob.groupBy({
      by: ['state'], where: { state: { in: [...ACTIVE_STATES] }, ...scopeWhere(scope) }, _count: { _all: true },
    });
    return new Map(groups.map((g) => [g.state, g._count._all]));
  }

  /**
   * operator-leftovers US-010: the entries of the stored reports of the enabled runners whose stored
   * capabilities have `leftovers`. An offline runner's report still counts, because it is the last thing
   * known. A job that is not terminal here, whose project is deleted, or that is outside the scope is not
   * answered; the rest are the oldest `finishedAt` first, then by job id.
   *
   * Review B4: the whole read is one bounded query. The reports are unpacked in the database and joined to the
   * jobs they name, so the scope, the terminal state, the cutoff, the order and the limit all apply there: no
   * runner row, capability blob or foreign job is read into this process, and the answer is at most `limit` rows
   * however large the fleet is. The report is untrusted JSON (the failure handling of the story: anything that is
   * not a list counts as empty), so an entry that is not a `JobLeftovers` is dropped by the query itself and does
   * not cost another entry its place in the limit.
   */
  async findLeftovers(scope: DashboardScope, finishedBefore: Date, limit: number): Promise<JobLeftover[]> {
    const rows = await this.db.$queryRaw<LeftoverRow[]>(Prisma.sql`
      SELECT r."id" AS "runnerId", r."name" AS "runnerName",
             j."id" AS "jobId", j."feature" AS "feature", j."projectId" AS "projectId", p."slug" AS "projectSlug",
             (element ->> 'processes')::int AS "processes", element -> 'programs' AS "programs",
             j."finishedAt" AS "finishedAt"
        FROM "Runner" r
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(r."leftovers") = 'array' THEN r."leftovers" ELSE '[]'::jsonb END
        ) AS entry(element)
        JOIN "FleetJob" j ON j."id" = (element ->> 'jobId')
        JOIN "Project" p ON p."id" = j."projectId" AND p."deletedAt" IS NULL
       WHERE r."enabled" = true
         -- The capability as the dashboard reads it: the shape the sync parser stores, with leftovers.
         AND jsonb_typeof(r."capabilities") = 'object'
         AND r."capabilities" -> 'leftovers' = 'true'::jsonb
         AND jsonb_typeof(r."capabilities" -> 'nax') = 'object'
         AND jsonb_typeof(r."capabilities" -> 'profiles') = 'object'
         AND jsonb_typeof(r."capabilities" -> 'credentials') = 'array'
         AND jsonb_typeof(r."capabilities" -> 'tools') = 'object'
         AND jsonb_typeof(r."capabilities" -> 'executors') = 'array'
         -- The report entry: a job id, a whole process count and program names, as US-009 stored them.
         AND jsonb_typeof(element) = 'object'
         AND jsonb_typeof(element -> 'jobId') = 'string'
         AND jsonb_typeof(element -> 'processes') = 'number'
         AND (element ->> 'processes') ~ '^[0-9]{1,9}$'
         AND jsonb_typeof(element -> 'programs') = 'array'
         AND NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(element -> 'programs') AS program(name)
            WHERE jsonb_typeof(program.name) <> 'string'
         )
         AND j."state" IN (${Prisma.join([...TERMINAL_STATES])})
         AND j."finishedAt" IS NOT NULL
         AND j."finishedAt" < ${finishedBefore}
         ${scope.kind === 'project' ? Prisma.sql`AND j."projectId" = ${scope.projectId}` : Prisma.empty}
       ORDER BY j."finishedAt" ASC, j."id" ASC, r."id" ASC
       LIMIT ${limit}
    `);
    return rows.map((row) => ({
      runnerId: row.runnerId, runnerName: row.runnerName, jobId: row.jobId, feature: row.feature,
      projectId: row.projectId, projectSlug: row.projectSlug, processes: row.processes,
      programs: row.programs, finishedAt: row.finishedAt,
    }));
  }

  /**
   * Permissions P3 (US-011): an ask is an engine `ApprovalRequest` with a `FleetApprovalAsk` link, so the
   * pending count and its oldest timestamp are read from the link. The link's `createdAt` is written in the
   * same transaction as the request, which is why it stands in for the ask's `requestedAt`.
   */
  async pendingSummaryByJob(jobIds: readonly string[]): Promise<PendingSummary[]> {
    if (jobIds.length === 0) return [];
    const groups = await this.db.fleetApprovalAsk.groupBy({
      by: ['jobId'], where: { jobId: { in: [...jobIds] }, request: { status: 'pending' } }, _count: { _all: true }, _min: { createdAt: true },
    });
    return groups.flatMap((g) => (g.jobId !== null && g._min.createdAt !== null
      ? [{ jobId: g.jobId, count: g._count._all, oldestRequestedAt: g._min.createdAt }]
      : []));
  }
}

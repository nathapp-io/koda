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
import { readCapabilities } from './dashboard-view';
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

/** One entry of a runner's stored leftover report, as the parser of US-009 stored it. */
interface ReportedLeftover {
  jobId: string;
  processes: number;
  programs: string[];
}

/**
 * operator-leftovers US-010: a stored report is untrusted JSON. Anything that is not a list counts as empty
 * (the failure handling of the story: the other runners are still read), and an entry that does not carry a
 * job id, a whole process count and its programs is left out.
 */
function storedLeftovers(raw: unknown): ReportedLeftover[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): ReportedLeftover[] => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { jobId, processes, programs } = entry as Record<string, unknown>;
    if (typeof jobId !== 'string' || typeof processes !== 'number' || !Number.isInteger(processes) || processes < 0) return [];
    if (!Array.isArray(programs) || !programs.every((one): one is string => typeof one === 'string')) return [];
    return [{ jobId, processes, programs }];
  });
}

/** Code-unit order, so two runs of the same input answer the same sequence on every host. */
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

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
   */
  async findLeftovers(scope: DashboardScope, finishedBefore: Date, limit: number): Promise<JobLeftover[]> {
    const runners = await this.db.runner.findMany({
      where: { enabled: true },
      orderBy: { id: 'asc' },
      select: { id: true, name: true, capabilities: true, leftovers: true },
    });
    const reported = runners.flatMap((runner) => {
      if (readCapabilities(runner.capabilities)?.leftovers !== true) return [];
      return storedLeftovers(runner.leftovers).map((entry) => ({ ...entry, runnerId: runner.id, runnerName: runner.name }));
    });
    if (reported.length === 0) return [];
    const jobs = await this.db.fleetJob.findMany({
      where: {
        id: { in: [...new Set(reported.map((entry) => entry.jobId))] },
        state: { in: [...TERMINAL_STATES] },
        finishedAt: { lt: finishedBefore },
        ...scopeWhere(scope),
      },
      select: { id: true, feature: true, projectId: true, finishedAt: true, project: { select: { slug: true } } },
    });
    const byId = new Map(jobs.map((job) => [job.id, job] as const));
    return reported
      .flatMap((entry): JobLeftover[] => {
        const job = byId.get(entry.jobId);
        if (job === undefined || job.finishedAt === null) return [];
        return [{
          runnerId: entry.runnerId, runnerName: entry.runnerName, jobId: job.id, feature: job.feature,
          projectId: job.projectId, projectSlug: job.project.slug, processes: entry.processes,
          programs: entry.programs, finishedAt: job.finishedAt,
        }];
      })
      .sort((a, b) => a.finishedAt.getTime() - b.finishedAt.getTime()
        || compareText(a.jobId, b.jobId) || compareText(a.runnerId, b.runnerId))
      .slice(0, limit);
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

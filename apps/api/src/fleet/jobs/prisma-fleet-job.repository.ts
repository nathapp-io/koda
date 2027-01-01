import type { ReviewDecision } from '@nathapp/fleet-protocol';
import type { ChatThreadKind } from '../common/thread-jobs';
import { Injectable } from '@nestjs/common';
import { FleetCommand as FleetCommandRow, FleetJob as JobRow, Prisma, PrismaClient } from '../../generated/prisma/client';
import { Paginate, PrismaService } from '@nathapp/nestjs-prisma';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';
import { FleetFlowState } from '../flows/flow-states';
import { FleetCommandAckResult, FleetCommandType, FleetJobState, FleetJobKind } from '../../common/enums';
import type { JobLeftovers, RunnerCapabilities, RunnerDiskUsage, BashMode, RuleOverrideAssign } from '../common/protocol';
import { FLEET_ASK_KEYS } from '../approvals/domain/approval.domain';
import { ACTIVE_STATES, RUNNER_HELD_STATES } from './job-state';
import { findAttentionFailureIds } from './attention-failures.query';
import type { ThreadAssign, ThreadBackend, ThreadMode } from '../common/thread-jobs';
import type { ThreadVariableScope } from '../common/thread-variables';
import type { ThreadMcpServerAssign } from '@nathapp/fleet-protocol';
import { readPublishMockSource } from '../mocks/publish-mock-source.query';
import { PROJECT_CODE_LIMITS, THREAD_LIMITS } from '../common/thread-jobs';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import { prNumberOfReviewFeature, reviewFeature } from '../common/review-jobs';
import { prNumberFor } from '../sync/pr-attribution.service';
import { bookkeeping } from '../../action-context/audit-coverage';
import { DELIVERABLE_STATUSES, deliveryText, MAX_DELIVERED_NOTES } from '../assistant/actions/outcome-delivery';
import { requestOutcomeNote } from '../assistant/requests/request-outcome-note';
import { THREAD_QUEUED_INPUT_LIMIT } from '../threads/thread-send-rules';
import { handoffRecordOf } from '../common/handoff-record';
import type { ConfigJobResult } from '../common/config-jobs';
import { parsePhaseResult, phaseInputOf } from '../common/phase-jobs';
import type { FlowStep } from '../flows/flow-steps';
import { PROJECT_MCP_SERVERS_MAX } from '../../projects/mcp/project-mcp.domain';
import {
  ActiveJobRef, agentInputOf, agentResultOf, DuplicateActiveJobError, DuplicatePhaseJobError, DuplicateMissionReviewError, fixOutcomeOf, FleetArtifactRecord, FleetCommandRecord, FleetJobEventRecord, FleetJobFilters, FixReady,
  FleetJobPrRulings, FleetJobPatch, FleetJobPostRun, FleetJobRecord, FleetJobStory, FleetJobWorkflow, FleetRepoRef, IFleetJobRepository, JobPrAttempt, JobRuleOverrideSummary, NewFleetJob,
  LEFTOVER_STOP_TTL_MS, RESTART_REQUEST_TTL_MS,
  ThreadAssignSource, PublishMockSource, PlacementRunnerRow, ProjectMcpForAssign, ProjectWebSettings, QueuedCandidate, QueuedCursor, QueuedScanFilter,
} from './domain/fleet-job.domain';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const stringRecord = (value: unknown): Record<string, string> => {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
};

const stringList = (value: unknown): string[] | null =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : null;

/**
 * US-008 (#370): the stored summary of an assigned rule override. The column is unconstrained JSON, so it is
 * mapped through a shape guard: a value this app did not write is absent (null), never an unchecked assertion.
 */
function toRuleOverrideSummary(value: unknown): JobRuleOverrideSummary | null {
  if (!isRecord(value)) return null;
  const { sha256, ruleFiles, rulesMode } = value;
  if (typeof sha256 !== 'string' || sha256.length === 0) return null;
  if (typeof ruleFiles !== 'number' || !Number.isInteger(ruleFiles) || ruleFiles < 0) return null;
  if (rulesMode !== 'merge' && rulesMode !== 'replace') return null;
  const rawContextMode = value['contextMode'];
  if (rawContextMode !== null && rawContextMode !== undefined && rawContextMode !== 'append' && rawContextMode !== 'replace') return null;
  const contextMode = rawContextMode === 'append' ? 'append' : rawContextMode === 'replace' ? 'replace' : null;
  return { sha256, ruleFiles, rulesMode, contextMode };
}

/**
 * thread-grow-in-place US-011/US-013: the worktree columns a THREAD ASSIGN carries — the repository's data, the
 * worktree's branch (`feature`) and its base ref. Every worktree row of a PROJECT SESSION, and the one worktree a
 * PROJECT PUBLISH or DISCARD addresses, are read with this select.
 */
const ASSIGN_WORKTREE_SELECT = {
  repoId: true, feature: true, baseRef: true,
  repo: { select: { owner: true, name: true, defaultBranch: true, provider: true, host: true } },
} as const;

/**
 * The repository columns a `FleetRepoRef` projection reads (`findProjectRepos` and the unbounded by-name lookup,
 * branch fix B5), so both map a repository to the same fields the token fence judges.
 */
const PROJECT_REPO_REF_SELECT = {
  id: true, projectId: true, provider: true, owner: true, name: true, defaultBranch: true,
  githubInstallationId: true, host: true,
  gitlabCredential: { select: { writeTokenUserId: true, writeTokenUsername: true } },
} as const;

type ProjectRepoRefRow = {
  id: string; projectId: string; provider: string; owner: string; name: string; defaultBranch: string;
  githubInstallationId: bigint | null; host: string;
  gitlabCredential: { writeTokenUserId: number; writeTokenUsername: string } | null;
};

function toProjectRepoRef({ gitlabCredential, ...row }: ProjectRepoRefRow): FleetRepoRef {
  return {
    ...row,
    provider: row.provider as FleetRepoRef['provider'],
    gitlabWriteUser: gitlabCredential == null ? null : {
      id: gitlabCredential.writeTokenUserId,
      username: gitlabCredential.writeTokenUsername,
    },
  };
}

/**
 * US-008 (#370): the rule files of a stored override, read defensively: a row koda did not write is not trusted,
 * so an entry that is not a `{ path, content }` pair is dropped rather than sent to a runner.
 */
function readRuleFiles(value: unknown): { path: string; content: string }[] {
  if (!Array.isArray(value)) return [];
  const rules: { path: string; content: string }[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    if (typeof entry['path'] !== 'string' || typeof entry['content'] !== 'string') continue;
    rules.push({ path: entry['path'], content: entry['content'] });
  }
  return rules;
}

const toJob = (r: JobRow): FleetJobRecord => ({
  ...r,
  prRulings: r.prRulings as unknown as FleetJobPrRulings | null,
  reviewDecisions: r.reviewDecisions as unknown as ReviewDecision[] | null,
  command: r.command as FleetJobKind,
  state: r.state as FleetJobState,
  requestedByType: r.requestedByType as 'USER' | 'AGENT',
  maxCostUsd: r.maxCostUsd.toString(),
  bashMode: r.bashMode as BashMode,
  costSpentUsd: r.costSpentUsd.toString(),
  costCarriedUsd: r.costCarriedUsd.toString(),
  stories: r.stories as unknown as FleetJobStory[] | null,
  postRun: r.postRun as unknown as FleetJobPostRun | null,
  workflow: r.workflow as unknown as FleetJobWorkflow | null,
  configResult: r.configResult as unknown as ConfigJobResult | null,
  // US-004: a `String?` column, mapped to the two outcomes the runner may report.
  fixOutcome: fixOutcomeOf(r.fixOutcome),
  fixReady: r.fixReady as unknown as FixReady | null,
  // US-003: both agent columns are unconstrained JSON, so they are mapped through their shape guards.
  agentInput: agentInputOf(r.agentInput),
  agentResult: agentResultOf(r.agentResult),
  phaseInput: phaseInputOf(r.phaseInput),
  phaseResult: parsePhaseResult(r.phaseResult),
  // US-003: the handoff record is unconstrained JSON too, so it is mapped through its shape guard.
  handoff: handoffRecordOf(r.handoff),
  // US-008: the summary of the rule override this job was assigned, through its own shape guard.
  ruleOverride: toRuleOverrideSummary(r.ruleOverride),
});

const toCommand = (r: FleetCommandRow): FleetCommandRecord => ({ ...r, type: r.type as FleetCommandType });

/**
 * attention-resolved-failures branch fix B2: one failed-state predicate per read attempt, keyed by both the
 * job row and the `leaseEpoch` the pull request was read for. A requeue bumps the epoch, so an old read's
 * write matches nothing even when the new attempt has failed again by the time the answer arrives.
 */
const prAttemptWhere = (attempts: readonly JobPrAttempt[]) =>
  attempts.map(({ id, leaseEpoch }) => ({
    id, leaseEpoch, state: { in: ['FAILED', 'ESCALATED', 'CRASHED'] },
  }));

@Injectable()
export class PrismaFleetJobRepository implements IFleetJobRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  /** Transaction-scoped inside txManager.run (nestjs-prisma ALS proxy). */
  private get db() {
    return this.prisma.client;
  }

  /**
   * attention-resolved-failures US-003: select only unresolved failures with a possible PR attribution, then
   * resolve numbers before limiting so malformed/foreign URLs do not consume the refresh batch.
   */
  async findRefreshableJobPrs(limit: number) {
    if (limit <= 0) return [];
    const ids = await findAttentionFailureIds(this.db, {});
    if (ids.length === 0) return [];
    const rows = await this.db.fleetJob.findMany({
      where: {
        id: { in: ids }, project: { deletedAt: null },
        OR: [{ resultPrUrl: { not: null } }, { feature: { startsWith: 'review-pr-' } }],
      },
      select: {
        id: true, feature: true, resultPrUrl: true, prState: true, prRefreshedAt: true, leaseEpoch: true,
        repo: { select: { id: true, projectId: true, provider: true, owner: true, name: true, githubInstallationId: true, host: true } },
      },
    });
    return rows.flatMap(({ feature, resultPrUrl, repo, ...row }) => {
      const prNumber = prNumberOfReviewFeature(feature) ?? (resultPrUrl ? prNumberFor(repo as FleetRepoRef, resultPrUrl) : null);
      return prNumber === null ? [] : [{ ...row, prNumber, repo: { ...repo, provider: repo.provider as 'github' | 'gitlab' } }];
    }).sort((a, b) => {
      const time = (a.prRefreshedAt?.getTime() ?? Number.NEGATIVE_INFINITY) - (b.prRefreshedAt?.getTime() ?? Number.NEGATIVE_INFINITY);
      return time || a.id.localeCompare(b.id);
    }).slice(0, limit).map(({ prRefreshedAt: _prRefreshedAt, ...row }) => row);
  }

  /**
   * Branch fix B2: the conditional update fences a refresh read from a concurrent requeue by attempt identity,
   * not state alone. A requeue bumps `leaseEpoch`, so a requeued job that failed again before this old read
   * returned is a different attempt and receives nothing.
   */
  async setJobPrState(attempts: readonly JobPrAttempt[], prState: string): Promise<number> {
    if (attempts.length === 0) return 0;
    const { count } = await bookkeeping('fleet.job-pr-refresh', () => this.db.fleetJob.updateMany({
      where: { OR: prAttemptWhere(attempts) },
      data: { prState, prRefreshedAt: new Date() },
    }));
    return count;
  }

  /** A failed forge read still advances the attempt timestamp, unless that attempt was requeued. */
  async touchJobPrRefresh(attempts: readonly JobPrAttempt[]): Promise<void> {
    if (attempts.length === 0) return;
    await bookkeeping('fleet.job-pr-refresh', () => this.db.fleetJob.updateMany({
      where: { OR: prAttemptWhere(attempts) },
      data: { prRefreshedAt: new Date() },
    }));
  }

  async findProjectWeb(projectId: string): Promise<ProjectWebSettings | null> {
    return this.db.project.findUnique({
      where: { id: projectId },
      select: { webEnabled: true, webSearchBackend: true, webSearchBaseUrl: true },
    });
  }

  /**
   * Non-secret enabled MCP settings for an eligible native thread, plus the instance allowlist.
   *
   * The read is bounded by the project's own server quota (thread-mcp review B8: `ProjectMcpService.create` refuses a
   * server past {@link PROJECT_MCP_SERVERS_MAX} under the project's row lock), so every enabled server reaches the
   * thread — the bound is here for the unbounded-`findMany` rule, not to leave a configured server out.
   */
  async findProjectMcp(projectId: string): Promise<ProjectMcpForAssign> {
    const [servers, setting] = await Promise.all([
      this.db.projectMcpServer.findMany({
        where: { projectId, enabled: true },
        orderBy: { serverId: 'asc' },
        take: PROJECT_MCP_SERVERS_MAX,
        select: {
          serverId: true, url: true, headers: true, tokenHeader: true, tokenScheme: true, transport: true, authKind: true,
          allowedTools: true, timeoutMs: true, instructions: true, approvedTools: true, readOnlyTools: true,
        },
      }),
      this.db.instanceSecuritySetting.findUnique({ where: { id: 'default' }, select: { mcpPrivateHosts: true } }),
    ]);
    return {
      servers: servers.map((server) => ({
        id: server.serverId,
        url: server.url,
        headers: stringRecord(server.headers),
        tokenHeader: server.tokenHeader,
        ...(server.authKind === 'oauth' ? { auth: 'oauth' as const } : {}),
        tokenScheme: server.tokenScheme as ThreadMcpServerAssign['tokenScheme'],
        // thread-mcp US-002: only `sse` is projected. The field means "not streamable HTTP", so an `http`
        // server's entry carries no `transport` at all and reads the same on a runner that predates it.
        ...(server.transport === 'sse' ? { transport: 'sse' as const } : {}),
        allowedTools: stringList(server.allowedTools),
        timeoutMs: server.timeoutMs,
        instructions: server.instructions,
        approvedTools: stringRecord(server.approvedTools),
        readOnlyTools: stringList(server.readOnlyTools) ?? [],
      })),
      privateHosts: stringList(setting?.mcpPrivateHosts) ?? [],
    };
  }

  async findRepo(repoId: string): Promise<FleetRepoRef | null> {
    const r = await this.db.fleetRepo.findUnique({
      where: { id: repoId },
      select: {
        id: true, projectId: true, provider: true, owner: true, name: true, defaultBranch: true, githubInstallationId: true,
        host: true, fixTrustDetectedChecks: true, fixAllowUnprotected: true,
        gitlabCredential: { select: { writeTokenUserId: true, writeTokenUsername: true } },
      },
    });
    return r ? {
      ...r,
      provider: r.provider as FleetRepoRef['provider'],
      gitlabWriteUser: r.gitlabCredential ? { id: r.gitlabCredential.writeTokenUserId, username: r.gitlabCredential.writeTokenUsername } : null,
    } : null;
  }

  /**
   * US-008 (#370): the repo's stored rule override, with its rule bodies, as the ASSIGN carries it. Null when
   * the repo has none. A row whose stored JSON is not a rules array is read as no override at all, so a broken
   * row never sends a half-built override to a runner.
   */
  async findRuleOverride(repoId: string): Promise<RuleOverrideAssign | null> {
    const row = await this.db.fleetRepoRuleOverride.findUnique({ where: { repoId } });
    if (!row) return null;
    if (!Array.isArray(row.rules)) return null;
    const rulesMode = row.rulesMode === 'replace' ? 'replace' : row.rulesMode === 'merge' ? 'merge' : null;
    if (rulesMode === null) return null;
    // The context is optional: a row without one carries no context, and a row with context content but
    // no usable mode is not a row this app wrote.
    let context: { content: string; mode: 'append' | 'replace' } | null = null;
    if (row.contextContent !== null) {
      if (row.contextMode !== 'append' && row.contextMode !== 'replace') return null;
      context = { content: row.contextContent, mode: row.contextMode };
    }
    return {
      sha256: row.sha256,
      rulesMode,
      rules: readRuleFiles(row.rules),
      ...(context === null ? {} : { context }),
    };
  }

  /**
   * US-008 (#370): the summary of the rule override a job was assigned. Null clears the column (SQL null), so a
   * job assigned without an override records none.
   */
  async setRuleOverrideSummary(jobId: string, summary: JobRuleOverrideSummary | null): Promise<void> {
    await this.db.fleetJob.update({
      where: { id: jobId },
      data: { ruleOverride: summary === null ? Prisma.DbNull : (summary as unknown as Prisma.InputJsonValue) },
    });
  }

  /**
   * 1c-b-D7: the project's repositories in the anchor order (`createdAt` ascending, ties by `id` ascending, like
   * `findAnchor`), bounded by the most a PROJECT session's ASSIGN can name or list as unavailable (10 + 50).
   */
  async findProjectRepos(projectId: string): Promise<FleetRepoRef[]> {
    const rows = await this.db.fleetRepo.findMany({
      where: { projectId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: PROJECT_CODE_LIMITS.maxRepos + PROJECT_CODE_LIMITS.maxUnavailable,
      select: PROJECT_REPO_REF_SELECT,
    });
    return rows.map(toProjectRepoRef);
  }

  /**
   * thread-grow-in-place (branch fix B5): one repository of the project by `owner/name`, resolved directly so an
   * open names any repository the project holds — `findProjectRepos` is the bounded mirror listing, and a
   * repository past its cap is still a repository of the project. A duplicate `owner/name` (the same name on two
   * GitLab hosts) resolves to the same row `findProjectRepos` lists first.
   */
  async findProjectRepoByName(projectId: string, owner: string, name: string): Promise<FleetRepoRef | null> {
    const row = await this.db.fleetRepo.findFirst({
      where: { projectId, owner, name },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: PROJECT_REPO_REF_SELECT,
    });
    return row ? toProjectRepoRef(row) : null;
  }

  async createJob(data: NewFleetJob): Promise<FleetJobRecord> {
    const { reviewDecisions, prRulings, agentInput, phaseInput, handoff, ...rest } = data;
    try {
      // US-002: a job with no requester type in its input was requested by a user (every caller before agents could dispatch).
      return toJob(await this.db.fleetJob.create({
        data: {
          ...rest, requestedByType: data.requestedByType ?? 'USER', maxCostUsd: new Prisma.Decimal(data.maxCostUsd),
          // US-003: an absent agent input is SQL null, so a non-AGENT job keeps the column empty (as it does for its result).
          agentInput: agentInput == null ? Prisma.DbNull : (agentInput as unknown as Prisma.InputJsonValue),
          phaseInput: phaseInput == null ? Prisma.DbNull : (phaseInput as unknown as Prisma.InputJsonValue),
          // US-003: a handoff RUN job's record; a job without one keeps the column empty.
          handoff: handoff == null ? Prisma.DbNull : (handoff as unknown as Prisma.InputJsonValue),
          ...(prRulings !== undefined ? { prRulings: prRulings === null ? Prisma.DbNull : (prRulings as unknown as Prisma.InputJsonValue) } : {}),
          ...(reviewDecisions !== undefined ? { reviewDecisions: reviewDecisions === null ? Prisma.DbNull : (reviewDecisions as unknown as Prisma.InputJsonValue) } : {}),
        },
      }));
    } catch (error) {
      // A new row can hit three unique constraints. `missionPhaseId` means the phase already has its job. The active
      // (repoId, feature) index and, for a scheduled job, the one-QUEUED-job-per-schedule index (S1b §3.1) both mean
      // an active job already exists.
      if (isUniqueViolation(error, 'missionPhaseId')) throw new DuplicatePhaseJobError();
      if (isUniqueViolation(error, 'missionReviewKey')) throw new DuplicateMissionReviewError();
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new DuplicateActiveJobError();
      // A dispatch raced the delete of its repo (FK on FleetRepo) or, for a scheduled job, of its schedule (FK on
      // JobSchedule). Both answer 404; the schedule ticker treats it as a vanished template (plan D199).
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') throw new NotFoundAppException({}, 'fleet.repos');
      throw error;
    }
  }

  async lockIdleThread(threadId: string): Promise<boolean> {
    const rows = await this.db.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
    if (rows.length === 0) return false;
    const active = await this.db.fleetJob.count({ where: { threadId, state: { in: [...ACTIVE_STATES] } } });
    return active === 0;
  }

  /**
   * Dispatches can share this lock. Updating deletedAt requires a conflicting row lock, so a soft delete
   * that arrives first makes this read return false and a later delete waits for the dispatch to commit.
   */
  async lockLiveProject(projectId: string): Promise<boolean> {
    const rows = await this.db.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Project" WHERE "id" = ${projectId} AND "deletedAt" IS NULL FOR SHARE`;
    return rows.length > 0;
  }

  async hasPhaseJob(missionPhaseId: string): Promise<boolean> {
    return (await this.db.fleetJob.count({ where: { missionPhaseId } })) > 0;
  }

  async hasMissionReviewJob(key: string): Promise<boolean> {
    return (await this.db.fleetJob.count({ where: { missionReviewKey: key } })) > 0;
  }

  async findActiveJobId(repoId: string, feature: string): Promise<string | null> {
    const row = await this.db.fleetJob.findFirst({
      where: { repoId, feature, state: { in: [...ACTIVE_STATES] } },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  async findReviewJobIdBetween(repoId: string, prNumber: number, from: Date, to: Date): Promise<string | null> {
    const row = await this.db.fleetJob.findFirst({
      where: {
        repoId,
        command: FleetJobKind.REVIEW,
        feature: reviewFeature(prNumber),
        createdAt: { gte: from, lte: to },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });
    return row?.id ?? null;
  }

  async findById(id: string): Promise<FleetJobRecord | null> {
    const r = await this.db.fleetJob.findUnique({ where: { id } });
    return r ? toJob(r) : null;
  }

  /**
   * US-004: the adoption is one UPDATE whose WHERE clause decides the race — a job another flow already owns (or a
   * dispatch that wrote its flow fields first) does not match, so nothing is written and the caller sees `false`.
   * US-001: the flow feature is written in the same UPDATE, so an adopted job is scoped like a dispatched one.
   */
  async adoptForFlow(jobId: string, flowId: string, flowFeatureId: string, step: FlowStep): Promise<boolean> {
    const result = await this.db.fleetJob.updateMany({
      where: { id: jobId, flowId: null },
      data: { flowId, flowStep: step, flowFeatureId },
    });
    return result.count > 0;
  }

  /**
   * `flowStep` stays: the attention list matches attempts by it, and placement and the ASSIGN payload treat the job
   * as the flow step it still is. STOPPED is final, so the flow itself needs no lock.
   */
  async detachFromStoppedFlow(jobId: string): Promise<void> {
    await this.db.fleetJob.updateMany({
      where: { id: jobId, flow: { is: { state: FleetFlowState.STOPPED } } },
      data: { flowId: null, flowFeatureId: null },
    });
  }

  async lockById(id: string, opts: { skipLocked?: boolean } = {}): Promise<FleetJobRecord | null> {
    const mode = opts.skipLocked ? Prisma.sql`FOR UPDATE SKIP LOCKED` : Prisma.sql`FOR UPDATE`;
    const rows = await this.db.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "FleetJob" WHERE "id" = ${id} ${mode}`;
    return rows.length === 0 ? null : this.findById(id);
  }

  async findPage(f: FleetJobFilters, page: IPageOption): Promise<IPageResult<FleetJobRecord>> {
    const where: Prisma.FleetJobWhereInput = {
      projectId: f.projectId,
      ...(f.state ? { state: f.state } : {}),
      ...(f.repoId ? { repoId: f.repoId } : {}),
      ...(f.runnerId ? { runnerId: f.runnerId } : {}),
      ...(f.requestedById ? { requestedById: f.requestedById } : {}),
      ...(f.feature ? { feature: f.feature } : {}),
      ...(f.scheduleId ? { scheduleId: f.scheduleId } : {}),
    };
    if (f.linked === 'schedule') where.scheduleId = f.scheduleId || { not: null };
    // Match findTicketsForJob so deleted tickets neither count nor match a filter.
    const visibleTicket = { ticket: { deletedAt: null, projectId: f.projectId } };
    if (f.linked === 'ticket') where.tickets = { some: visibleTicket };
    if (f.linked === 'thread') where.thread = { is: { kind: { not: 'WORKSPACE' } } };
    // Keep exact-state and group predicates conjunctive, including on count queries.
    if (f.group === 'active') where.AND = { state: { in: [...ACTIVE_STATES] } };
    if (f.group === 'attention') {
      // FleetApprovalAsk.jobId has no Prisma relation. Match countPendingByJob before pagination.
      const pending = await this.db.fleetApprovalAsk.groupBy({
        by: ['jobId'],
        where: {
          projectId: f.projectId, jobId: { not: null },
          request: { status: 'pending', permissionKey: { in: [...FLEET_ASK_KEYS] } },
        },
      });
      const failureIds = await findAttentionFailureIds(this.db, { projectIds: [f.projectId] });
      where.OR = [
        { id: { in: failureIds } },
        { id: { in: pending.flatMap(({ jobId }) => jobId ? [jobId] : []) } },
      ];
    }
    const rows = await Paginate(this.db.fleetJob, page, {
      where, orderBy: [{ queuedAt: 'desc' }, { id: 'desc' }],
      include: { _count: { select: { tickets: { where: visibleTicket } } } },
    });
    return rows.remap((m: JobRow & { _count: { tickets: number } }) => ({ ...toJob(m), ticketCount: m._count.tickets }));
  }

  async casAssign(jobId: string, runnerId: string, runnerBootId: string, now: Date): Promise<number | null> {
    // Prisma stores DateTime as UTC in `timestamp(3)`; bind the ISO string and cast, so the session
    // time zone can never shift it (a zone in the input is ignored for `timestamp without time zone`).
    const at = now.toISOString();
    const rows = await this.db.$queryRaw<Array<{ leaseEpoch: number }>>`
      UPDATE "FleetJob"
         SET "state" = 'ASSIGNED', "runnerId" = ${runnerId}, "runnerBootId" = ${runnerBootId},
             "leaseEpoch" = "leaseEpoch" + 1, "assignedAt" = CAST(${at} AS timestamp(3)),
             "ackedRunnerSeq" = 0, "updatedAt" = CAST(${at} AS timestamp(3))
       WHERE "id" = ${jobId} AND "state" = 'QUEUED'
   RETURNING "leaseEpoch"`;
    return rows[0]?.leaseEpoch ?? null;
  }

  async update(id: string, patch: FleetJobPatch): Promise<FleetJobRecord> {
    const { bumpEpoch, maxCostUsd, costSpentUsd, costCarriedUsd, progress, stories, postRun, workflow, configResult, fixReady, prRulings, agentResult, phaseResult, ...rest } = patch;
    const data: Prisma.FleetJobUpdateInput = {
      ...rest,
      ...(maxCostUsd !== undefined ? { maxCostUsd: new Prisma.Decimal(maxCostUsd) } : {}),
      ...(costSpentUsd !== undefined ? { costSpentUsd: new Prisma.Decimal(costSpentUsd) } : {}),
      ...(costCarriedUsd !== undefined ? { costCarriedUsd: new Prisma.Decimal(costCarriedUsd) } : {}),
      ...(progress !== undefined ? { progress: progress === null ? Prisma.DbNull : (progress as Prisma.InputJsonValue) } : {}),
      ...(stories !== undefined ? { stories: stories === null ? Prisma.DbNull : (stories as unknown as Prisma.InputJsonValue) } : {}),
      ...(postRun !== undefined ? { postRun: postRun === null ? Prisma.DbNull : (postRun as unknown as Prisma.InputJsonValue) } : {}),
      ...(workflow !== undefined ? { workflow: workflow === null ? Prisma.DbNull : (workflow as unknown as Prisma.InputJsonValue) } : {}),
      ...(configResult !== undefined ? { configResult: configResult === null ? Prisma.DbNull : (configResult as unknown as Prisma.InputJsonValue) } : {}),
      ...(prRulings !== undefined ? { prRulings: prRulings === null ? Prisma.DbNull : (prRulings as unknown as Prisma.InputJsonValue) } : {}),
      ...(fixReady !== undefined ? { fixReady: fixReady === null ? Prisma.DbNull : (fixReady as unknown as Prisma.InputJsonValue) } : {}),
      // US-003: the mirror's result; `null` clears the column (SQL null) on requeue rather than storing JSON null.
      ...(agentResult !== undefined ? { agentResult: agentResult === null ? Prisma.DbNull : (agentResult as unknown as Prisma.InputJsonValue) } : {}),
      ...(phaseResult !== undefined ? { phaseResult: phaseResult === null ? Prisma.DbNull : (phaseResult as unknown as Prisma.InputJsonValue) } : {}),
      ...(bumpEpoch ? { leaseEpoch: { increment: 1 } } : {}),
    };
    try {
      return toJob(await this.db.fleetJob.update({ where: { id }, data }));
    } catch (error) {
      // Requeue into a (repoId, feature) that has an active job (spec §5.3: "the partial index still applies").
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new DuplicateActiveJobError();
      throw error;
    }
  }

  /**
   * US-004: the SQL filter is the composition this story is about — state, live project, kind and pin are decided
   * once in the database, so a page never fills with jobs the runner could not take. Paging is a keyset on
   * `(queuedAt, id)`: `queuedAt` alone is not unique (a schedule tick queues several jobs at once), so the tie is
   * broken by `id` and the cursor compares the pair.
   */
  async findQueuedPage(filter: QueuedScanFilter, limit: number, after: QueuedCursor | null): Promise<QueuedCandidate[]> {
    const rows = await this.db.fleetJob.findMany({
      where: {
        state: FleetJobState.QUEUED,
        project: { deletedAt: null },
        command: filter.threads ? FleetJobKind.THREAD : { not: FleetJobKind.THREAD },
        OR: [{ pinnedRunnerId: null }, { pinnedRunnerId: filter.runnerId }],
        ...(after
          ? { AND: [{ OR: [{ queuedAt: { gt: after.queuedAt } }, { queuedAt: after.queuedAt, id: { gt: after.id } }] }] }
          : {}),
      },
      orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true, queuedAt: true, command: true, projectId: true, repoId: true },
    });
    return rows;
  }

  /** US-001: the project's unstarted jobs, oldest first. ASSIGNED rides along because an unacked ASSIGN is still unstarted. */
  async findProjectUnstartedIds(projectId: string, limit: number): Promise<string[]> {
    const rows = await this.db.fleetJob.findMany({
      where: { projectId, state: { in: [FleetJobState.QUEUED, FleetJobState.ASSIGNED] }, cancelRequestedAt: null },
      orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  async findRunnerHeld(runnerId: string): Promise<FleetJobRecord[]> {
    const rows = await this.db.fleetJob.findMany({ where: { runnerId, state: { in: [...RUNNER_HELD_STATES] } }, orderBy: { id: 'asc' } });
    return rows.map(toJob);
  }

  /**
   * US-003: the flow's live jobs in job-id order — the candidate list a flow stop locks in that same order.
   * RUNNER_HELD_STATES is not reused: it carries UPLOADING, which a stopped flow deliberately leaves alone.
   */
  async findFlowLiveJobs(flowId: string): Promise<FleetJobRecord[]> {
    const rows = await this.db.fleetJob.findMany({
      where: { flowId, state: { in: [FleetJobState.QUEUED, FleetJobState.ASSIGNED, FleetJobState.RUNNING] } },
      orderBy: { id: 'asc' },
    });
    return rows.map(toJob);
  }

  async findMissionLiveJobs(missionId: string): Promise<FleetJobRecord[]> {
    const rows = await this.db.fleetJob.findMany({
      where: { missionId, state: { in: [FleetJobState.QUEUED, FleetJobState.ASSIGNED, FleetJobState.RUNNING] } },
      orderBy: { id: 'asc' },
    });
    return rows.map(toJob);
  }

  async findSilentHeldIds(runnerSeenBefore: Date): Promise<string[]> {
    const rows = await this.db.fleetJob.findMany({
      where: { state: { in: [...RUNNER_HELD_STATES] }, runner: { lastSeenAt: { lt: runnerSeenBefore } } },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  async recordRunnerSync(runnerId: string, s: { now: Date; bootId: string; daemonVersion: string; protocolVersion: number; capabilities?: RunnerCapabilities; diskUsage?: RunnerDiskUsage; leftovers?: JobLeftovers[] }) {
    const before = await this.db.runner.findUnique({ where: { id: runnerId }, select: { bootId: true, enabled: true, capabilities: true } });
    if (!before) return null;
    await this.db.runner.update({
      where: { id: runnerId },
      data: {
        lastSeenAt: s.now, bootId: s.bootId, daemonVersion: s.daemonVersion, protocolVersion: s.protocolVersion,
        // D131: a new boot id is a daemon restart; the same boot id keeps the recorded start.
        ...(before.bootId !== s.bootId ? { bootedAt: s.now } : {}),
        ...(s.capabilities ? { capabilities: s.capabilities as unknown as Prisma.InputJsonValue } : {}),
        // worktree-cleanup US-003: the runner's latest disk measurement; a sync that carries none keeps the last one.
        ...(s.diskUsage !== undefined ? { diskUsage: s.diskUsage as unknown as Prisma.InputJsonValue } : {}),
        // operator-leftovers US-009: the complete report of the newest look and the time of this sync. A sync that
        // carries none keeps both; an empty list is a report too and replaces the stored one.
        ...(s.leftovers !== undefined ? { leftovers: s.leftovers as unknown as Prisma.InputJsonValue, leftoversAt: s.now } : {}),
      },
    });
    // worktree-cleanup US-003: the capabilities in force after this sync — the reported ones, or the ones already
    // stored when the request carries none — so the response is built from what placement trusts.
    const capabilities = (s.capabilities ?? before.capabilities) as unknown as RunnerCapabilities | null | undefined;
    return { previousBootId: before.bootId, enabled: before.enabled, ...(capabilities ? { capabilities } : {}) };
  }

  /**
   * US-005: the runner's waiting re-probe request. It lives on the runner row, which this repository
   * already reads (recordRunnerSync, lockRunners), and the sync that consumes it is here.
   */
  async hasPendingReprobe(runnerId: string): Promise<boolean> {
    const row = await this.db.runner.findUnique({ where: { id: runnerId }, select: { reprobeRequestedAt: true } });
    return row?.reprobeRequestedAt != null;
  }

  /**
   * US-005: one conditional UPDATE, so the row lock decides the race: two concurrent syncs both issue it,
   * the second re-reads the row after the first commits, finds the column null and changes nothing.
   * `$executeRaw` answers the row count, which is exactly "did this call take the request".
   */
  async takeReprobeRequest(runnerId: string): Promise<boolean> {
    const changed = await this.db.$executeRaw`
      UPDATE "Runner" SET "reprobeRequestedAt" = NULL
       WHERE "id" = ${runnerId} AND "reprobeRequestedAt" IS NOT NULL`;
    return changed === 1;
  }

  /**
   * operator-actions US-007: the runner's waiting restart request, only while a take would still deliver it. A
   * request older than `RESTART_REQUEST_TTL_MS` is deliberately not "pending": it wakes nothing and the take that
   * follows clears it. A request made for a boot the runner no longer runs is not pending either: the daemon it was
   * meant for is gone (review B2).
   */
  async hasPendingRestart(runnerId: string, now: Date): Promise<boolean> {
    const row = await this.db.runner.findUnique({
      where: { id: runnerId },
      select: { restartRequestedAt: true, restartRequestedBootId: true, bootId: true },
    });
    const requestedAt = row?.restartRequestedAt;
    if (requestedAt == null || row.restartRequestedBootId !== row.bootId) return false;
    return requestedAt.getTime() >= now.getTime() - RESTART_REQUEST_TTL_MS;
  }

  /**
   * operator-actions US-007: one statement, so the row lock decides the race — the CTE reads the request under
   * `FOR UPDATE` and the UPDATE clears it, and a second concurrent take finds the column null and updates nothing.
   * The old value travels back with the clearing row, which is what tells a request still worth sending from one
   * that is already too old: either way the column ends up null, but only the fresh one answers true.
   *
   * Review B2: the boot the request was made for travels back too. A runner that already came back on another boot
   * moved past the problem on its own, so the request is discarded — cleared, and answered false — while a request
   * created for that replacement boot carries its id and is delivered normally.
   *
   * Review B2 (re-review): `bootId` is the boot of the sync taking the request, and it filters both CTEs, so the
   * statement touches nothing at all when the runner row is on another boot. An overlapping poll of a boot that is
   * gone then leaves the request where it is, for the poll of the boot it names to take and answer with.
   */
  async takeRestartRequest(runnerId: string, now: Date, bootId?: string): Promise<boolean> {
    // The two-argument call the spec writes keeps comparing the request with the boot stored on the row.
    const bootFilter = bootId === undefined ? Prisma.empty : Prisma.sql`AND "bootId" = ${bootId}`;
    const rows = await this.db.$queryRaw<Array<{ requestedAt: Date; requestedBootId: string | null; bootId: string }>>`
      WITH current AS (
        SELECT "restartRequestedAt" AS "requestedAt", "restartRequestedBootId" AS "requestedBootId", "bootId"
          FROM "Runner"
         WHERE "id" = ${runnerId} AND "restartRequestedAt" IS NOT NULL ${bootFilter}
           FOR UPDATE
      ), cleared AS (
        UPDATE "Runner" SET "restartRequestedAt" = NULL, "restartRequestedBootId" = NULL
         WHERE "id" = ${runnerId} AND "restartRequestedAt" IS NOT NULL ${bootFilter}
        RETURNING "id"
      )
      SELECT current."requestedAt", current."requestedBootId", current."bootId" FROM current, cleared`;
    const row = rows[0];
    if (row === undefined) return false;
    if (row.requestedBootId !== row.bootId) return false;
    return row.requestedAt.getTime() >= now.getTime() - RESTART_REQUEST_TTL_MS;
  }

  /** operator-leftovers US-012: stale, missing and disabled requests do not wake a sync. */
  async hasPendingLeftoverStop(runnerId: string, now: Date): Promise<boolean> {
    const row = await this.db.runner.findUnique({
      where: { id: runnerId },
      select: { enabled: true, leftoverStopJobIds: true, leftoverStopRequestedAt: true },
    });
    return row?.enabled === true && (row.leftoverStopJobIds?.length ?? 0) > 0 && row.leftoverStopRequestedAt !== null &&
      row.leftoverStopRequestedAt.getTime() >= now.getTime() - LEFTOVER_STOP_TTL_MS;
  }

  /**
   * Clears the ids and their timestamp together, even when stale or disabled. The single UPDATE serializes
   * concurrent syncs; only the caller that clears a fresh request on an enabled runner receives its ids.
   */
  async takeLeftoverStops(runnerId: string, now: Date): Promise<string[]> {
    const rows = await this.db.$queryRaw<Array<{ jobIds: string[] }>>`
      WITH current AS (
        SELECT "enabled", "leftoverStopJobIds" AS "jobIds", "leftoverStopRequestedAt" AS "requestedAt"
          FROM "Runner" WHERE "id" = ${runnerId} FOR UPDATE
      ), cleared AS (
        UPDATE "Runner" SET "leftoverStopJobIds" = ARRAY[]::TEXT[], "leftoverStopRequestedAt" = NULL
         WHERE "id" = ${runnerId} AND (cardinality("leftoverStopJobIds") > 0 OR "leftoverStopRequestedAt" IS NOT NULL)
        RETURNING "id"
      )
      SELECT CASE WHEN current."enabled" = TRUE
                        AND current."requestedAt" >= ${new Date(now.getTime() - LEFTOVER_STOP_TTL_MS)}
                  THEN current."jobIds" ELSE ARRAY[]::TEXT[] END AS "jobIds"
        FROM current, cleared`;
    return rows[0]?.jobIds ?? [];
  }

  async findPlacementRunners(ids?: readonly string[]): Promise<PlacementRunnerRow[]> {
    const rows = await this.db.runner.findMany({
      where: ids ? { id: { in: [...ids] } } : {},
      orderBy: { id: 'asc' },
      select: { id: true, name: true, enabled: true, lastSeenAt: true, bootedAt: true, labels: true, capacity: true, capabilities: true, bootId: true, protocolVersion: true, threadCapacity: true },
    });
    // Stored capabilities were validated by parseCapabilities at enroll/sync time.
    return rows.map((r) => ({ ...r, capabilities: r.capabilities as unknown as RunnerCapabilities }));
  }

  async lockRunners(ids?: readonly string[]): Promise<string[]> {
    if (ids && ids.length === 0) return [];
    const filter = ids ? Prisma.sql`WHERE "id" IN (${Prisma.join([...ids])})` : Prisma.empty;
    const rows = await this.db.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Runner" ${filter} ORDER BY "id" FOR UPDATE`;
    return rows.map((r) => r.id);
  }

  async findActiveLoads(runnerIds: readonly string[]): Promise<ActiveJobRef[]> {
    if (runnerIds.length === 0) return [];
    const rows = await this.db.fleetJob.findMany({
      where: { runnerId: { in: [...runnerIds] }, state: { in: [...RUNNER_HELD_STATES] } },
      select: { runnerId: true, repoId: true, command: true, projectId: true, bashMode: true },
    });
    return rows.map((r) => ({ runnerId: r.runnerId as string, repoId: r.repoId, command: r.command, projectId: r.projectId, bashMode: r.bashMode }));
  }

  async findThreadTokenScope(jobId: string): Promise<{ threadId: string; kind: ChatThreadKind; action: string } | null> {
    const turn = await this.db.fleetThreadTurn.findUnique({
      where: { jobId },
      select: { threadId: true, action: true, thread: { select: { kind: true } } },
    });
    // Preserve both non-repo kinds; legacy or unknown kinds retain REPO scope.
    return turn ? { threadId: turn.threadId, kind: turn.thread.kind === 'WORKSPACE' ? 'WORKSPACE' : turn.thread.kind === 'PROJECT' ? 'PROJECT' : 'REPO', action: turn.action } : null;
  }

  /**
   * US-006: the thread's own credential scope. A REPO thread resolves in its own repo; a PROJECT or
   * WORKSPACE thread has no repo scope of its own (`repoId: null`), so its project key answers — the
   * thread's anchor project is non-null even for a WORKSPACE thread.
   */
  async findThreadCredentialScope(jobId: string): Promise<{ projectId: string; repoId: string | null } | null> {
    const turn = await this.db.fleetThreadTurn.findUnique({
      where: { jobId },
      select: { thread: { select: { projectId: true, kind: true, repoId: true } } },
    });
    if (!turn) return null;
    const { projectId, kind, repoId } = turn.thread;
    return { projectId, repoId: kind === 'REPO' ? repoId : null };
  }

  async findThreadVariableScope(jobId: string): Promise<ThreadVariableScope | null> {
    const turn = await this.db.fleetThreadTurn.findUnique({
      where: { jobId },
      select: { action: true, thread: { select: { status: true, projectId: true, kind: true, repoId: true, mode: true, backend: true } } },
    });
    if (!turn) return null;
    const { status, projectId, kind, repoId, mode, backend } = turn.thread;
    // Kind and mode are passed as stored: an unknown one is not eligible.
    return {
      active: status === 'ACTIVE',
      action: turn.action,
      kind: kind as ChatThreadKind,
      mode: mode as ThreadMode,
      backendKind: (backend as unknown as ThreadBackend).kind,
      projectId,
      repoId: kind === 'REPO' ? repoId : null,
    };
  }

  async hasThreadWorktree(threadId: string, repoId: string): Promise<boolean> {
    return (await this.db.threadWorktree.findUnique({
      where: { threadId_repoId: { threadId, repoId } }, select: { id: true },
    })) !== null;
  }

  async findThreadAssign(jobId: string): Promise<ThreadAssignSource | null> {
    const turn = await this.db.fleetThreadTurn.findUnique({ where: { jobId } });
    if (!turn) return null;
    const thread = await this.db.chatThread.findUnique({
      where: { id: turn.threadId },
      select: {
        feature: true, title: true, kind: true,
        ...(turn.action === 'SESSION' ? { worktrees: {
          // worktree-cleanup US-004: a removed worktree is history, never part of the runner's assignment.
          where: { removedAt: null },
          orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
          select: ASSIGN_WORKTREE_SELECT,
        } } : {}),
      },
    });
    if (!thread) return null;
    // thread-grow-in-place US-013 (F1): a PROJECT PUBLISH or DISCARD addresses one worktree, and the ASSIGN carries
    // that row so the runner publishes (and discards) on the worktree's own feature instead of the thread's
    // `thread-<id>` placeholder. It is read here rather than in the thread select above: a REPO thread's action keeps
    // its single `threads/<id>/wt` layout and reads no worktree row at all.
    // thread-images US-005: the turn's initial message carries its images, in `position` order, so the runner reads
    // the same refs a live `THREAD_INPUT` would. A message row read without the relation (an older stub) carries none.
    //
    // thread-steer US-004: a turn a waiting batch started names its lead, and the messages it joined are `pending` with
    // `batchLeadId` = the lead. The assign carries that batch exactly as the live `THREAD_INPUT` did — the lead's text,
    // then each joined message's, joined with a blank line, and their images in the same order — so a requeued turn
    // starts with what the person actually wrote. The stored messages keep their own content; nothing is rewritten.
    const batch = turn.initialMessageId ? await this.db.chatMessage.findMany({
      where: { OR: [{ id: turn.initialMessageId }, { batchLeadId: turn.initialMessageId }] },
      orderBy: { seq: 'asc' },
      take: THREAD_QUEUED_INPUT_LIMIT,
      select: { id: true, content: true, images: { select: { id: true, mime: true, sha256: true, sizeBytes: true }, orderBy: { position: 'asc' } } },
    }) : [];
    const lead = batch.find((row) => row.id === turn.initialMessageId) ?? null;
    const joined = batch.filter((row) => row.id !== turn.initialMessageId);
    const images = (lead ? [lead, ...joined].flatMap((row) => row.images) : [])
      .map((image) => ({ id: image.id, mime: image.mime, sha256: image.sha256, sizeBytes: image.sizeBytes }));
    const text = lead === null ? null : [lead, ...joined].map((row) => row.content).join('\n\n');
    // Every PROJECT SESSION carries the full count into placement, even for an old runner.
    // One row per repository of this project: do not apply the mirror repository cap here.
    const sessionWorktrees = thread.kind === 'PROJECT' && turn.action === 'SESSION' ? thread.worktrees ?? [] : undefined;
    // US-013 (F1): the one worktree a PROJECT PUBLISH or DISCARD addresses, named by the turn's repository.
    // worktree-cleanup US-004: a removed row is left out of the assignment, exactly as if the repository had no row.
    const actionWorktree = thread.kind === 'PROJECT' && turn.action !== 'SESSION' && turn.repoId
      ? await this.db.threadWorktree.findUnique({
        where: { threadId_repoId: { threadId: turn.threadId, repoId: turn.repoId }, removedAt: null },
        select: ASSIGN_WORKTREE_SELECT,
      })
      : null;
    const worktrees = sessionWorktrees
      ?? (actionWorktree === null ? undefined : [actionWorktree]);
    return {
      ...(worktrees ? { worktrees: worktrees.map(w => ({
        repoId: w.repoId, feature: w.feature, baseRef: w.baseRef,
        owner: w.repo.owner, name: w.repo.name, defaultBranch: w.repo.defaultBranch,
        provider: w.repo.provider as 'github' | 'gitlab', ...(w.repo.host ? { host: w.repo.host } : {}),
      })) } : {}),
      ...((turn.action === 'PUBLISH' || turn.action === 'DISCARD') && turn.repoId ? { targetRepoId: turn.repoId } : {}),
      // 1a-R1: the API always names the thread's kind; a row that says something else (or nothing) is a REPO thread.
      mode: (turn.mode ?? 'read') as ThreadAssign['mode'],
      threadId: turn.threadId, action: turn.action as ThreadAssign['action'], kind: thread.kind === 'WORKSPACE' ? 'WORKSPACE' : thread.kind === 'PROJECT' ? 'PROJECT' : 'REPO',
      // 1a-R1: a PROJECT thread has no feature of its own; the runner still needs a name for the workdir.
      feature: thread.feature ?? `thread-${turn.threadId}`, resume: turn.resume,
      instructions: turn.instructions, backend: turn.backend as unknown as ThreadAssign['backend'],
      skills: turn.skills as unknown as ThreadAssign['skills'],
      initialMessage: lead !== null && text !== null
        ? { messageId: lead.id, text: await this.initialMessageText({ id: lead.id, content: text }), ...(images.length > 0 ? { images } : {}) }
        : null,
      title: thread.title,
      ...(turn.action === 'PUBLISH' && turn.openPr && typeof turn.prBody === 'string' ? { openPr: true as const, prBody: turn.prBody } : {}),
    };
  }

  async findPublishMockSource(jobId: string): Promise<PublishMockSource | null> {
    const turn = await this.db.fleetThreadTurn.findUnique({ where: { jobId }, select: { threadId: true, repoId: true } });
    if (!turn) return null;
    // A turn from before `repoId` addresses its thread's only worktree.
    return readPublishMockSource(this.db, turn.threadId, turn.repoId);
  }

  async recordTurnMockSet(jobId: string, record: { leaseEpoch: number; sha256: string | null; sent: boolean }): Promise<void> {
    await this.db.fleetThreadTurn.update({
      where: { jobId },
      data: { mockSetSha256: record.sha256, mockSetSent: record.sent, mockSetLeaseEpoch: record.leaseEpoch },
    });
  }

  /**
   * 2aw-D4: the text a new-turn job hands its agent. The notes are rebuilt from the actions `sendMessage` delivered
   * on this message (2aw-D3), never read back from the `system` notes, and nothing is written here, so every assign of
   * the same job answers the same text — including the assign after a requeue.
   *
   * thread-pipeline-awareness US-005: the outcome ledger's delivered rows are rebuilt the same way, after the action
   * links and each oldest first, so the rebuilt text equals the text `deliverOutcomeNotes` handed to the turn.
   */
  private async initialMessageText(message: { id: string; content: string }): Promise<string> {
    const links = await this.db.assistantActionRequest.findMany({
      where: { deliveredMessageId: message.id, request: { status: { in: [...DELIVERABLE_STATUSES] } } },
      orderBy: [{ createdAt: 'asc' }, { requestId: 'asc' }],
      take: MAX_DELIVERED_NOTES,
      select: { requestId: true, tool: true, request: { select: { status: true, result: true } } },
    });
    const actionNotes = links.map((link) => requestOutcomeNote({
      requestId: link.requestId,
      tool: link.tool,
      status: link.request.status as (typeof DELIVERABLE_STATUSES)[number],
      result: link.request.result,
    }));
    // US-005: a message that already took `MAX_DELIVERED_NOTES` action links carried no ledger row, so the read is
    // skipped rather than asked for an empty page.
    const outcomes = links.length >= MAX_DELIVERED_NOTES ? [] : await this.db.threadOutcome.findMany({
      where: { deliveredMessageId: message.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: MAX_DELIVERED_NOTES - links.length,
      select: { id: true, content: true },
    });
    const notes = [...actionNotes, ...outcomes.map((outcome) => outcome.content)];
    return deliveryText(notes, message.content, THREAD_LIMITS.messageMaxBytes).text;
  }

  async pinThreadRunner(threadId: string, runnerId: string): Promise<void> {
    await this.db.chatThread.updateMany({ where: { id: threadId, runnerId: null }, data: { runnerId } });
  }

  /**
   * Append a server or runner event. **Must be called inside `txManager.run` while the
   * caller holds the job's row lock** (`lockById` with `FOR UPDATE`). The increment of
   * `eventSeq` is two queries and is serialised by that lock; outside the lock the
   * @@unique([jobId, seq]) index would surface duplicate seq values as P2002.
   * Plan D2 / review 2b TYPE-2 maps the runnerSeq-side P2002 to a no-op so the caller
   * still makes progress on a same-`(jobId, leaseEpoch, runnerSeq)` insert (a retry
   * whose prior sync was interrupted between the server-side read and write).
   */
  async appendEvent(jobId: string, e: { leaseEpoch: number; runnerSeq: number | null; type: string; payload: unknown }): Promise<FleetJobEventRecord> {
    const { eventSeq } = await this.db.fleetJob.update({ where: { id: jobId }, data: { eventSeq: { increment: 1 } }, select: { eventSeq: true } });
    try {
      return await this.db.fleetJobEvent.create({
        data: { jobId, seq: eventSeq, leaseEpoch: e.leaseEpoch, runnerSeq: e.runnerSeq, type: e.type, payload: e.payload as Prisma.InputJsonValue },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' && e.runnerSeq !== null) {
        const existing = await this.db.fleetJobEvent.findUnique({
          where: { jobId_leaseEpoch_runnerSeq: { jobId, leaseEpoch: e.leaseEpoch, runnerSeq: e.runnerSeq } },
        });
        if (existing) return existing;
      }
      throw error;
    }
  }

  findRunnerEvents(jobId: string, leaseEpoch: number, runnerSeqs: readonly number[]): Promise<FleetJobEventRecord[]> {
    return this.db.fleetJobEvent.findMany({ where: { jobId, leaseEpoch, runnerSeq: { in: [...runnerSeqs] } }, orderBy: { runnerSeq: 'asc' } });
  }

  findRunnerEventsAfter(jobId: string, leaseEpoch: number, afterRunnerSeq: number): Promise<FleetJobEventRecord[]> {
    return this.db.fleetJobEvent.findMany({ where: { jobId, leaseEpoch, runnerSeq: { gt: afterRunnerSeq } }, orderBy: { runnerSeq: 'asc' } });
  }

  async findEventPage(jobId: string, page: IPageOption): Promise<IPageResult<FleetJobEventRecord>> {
    const rows = await Paginate(this.db.fleetJobEvent, page, { where: { jobId }, orderBy: [{ seq: 'asc' }] });
    return rows.remap((m: FleetJobEventRecord) => m);
  }

  async createCommand(c: { runnerId: string; jobId: string; type: FleetCommandType; leaseEpoch: number; payload: object; mockSetUnsentSha256?: string }): Promise<FleetCommandRecord> {
    return toCommand(await this.db.fleetCommand.create({ data: { ...c, payload: c.payload as Prisma.InputJsonValue } }));
  }

  async findPendingCommands(runnerId: string): Promise<FleetCommandRecord[]> {
    const rows = await this.db.fleetCommand.findMany({ where: { runnerId, ackedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    return rows.map(toCommand);
  }

  async markDelivered(ids: readonly string[], now: Date): Promise<void> {
    if (ids.length === 0) return;
    await this.db.fleetCommand.updateMany({ where: { id: { in: [...ids] }, deliveredAt: null }, data: { deliveredAt: now } });
  }

  async findCommand(id: string): Promise<FleetCommandRecord | null> {
    const r = await this.db.fleetCommand.findUnique({ where: { id } });
    return r ? toCommand(r) : null;
  }

  async ackCommand(id: string, result: string, now: Date): Promise<boolean> {
    const { count } = await this.db.fleetCommand.updateMany({ where: { id, ackedAt: null }, data: { ackedAt: now, ackResult: result } });
    return count > 0;
  }

  async findPendingCommand(f: { jobId: string; type: FleetCommandType; runnerId?: string; leaseEpoch?: number }): Promise<FleetCommandRecord | null> {
    const r = await this.db.fleetCommand.findFirst({
      where: {
        jobId: f.jobId, type: f.type, ackedAt: null,
        ...(f.runnerId ? { runnerId: f.runnerId } : {}),
        ...(f.leaseEpoch !== undefined ? { leaseEpoch: f.leaseEpoch } : {}),
      },
    });
    return r ? toCommand(r) : null;
  }

  async withdrawPendingCommands(jobId: string, now: Date, opts: { types?: readonly FleetCommandType[] } = {}): Promise<number> {
    const type = opts.types ? { in: [...opts.types] } : { not: FleetCommandType.ABANDON };
    const { count } = await this.db.fleetCommand.updateMany({
      where: { jobId, ackedAt: null, type },
      data: { ackedAt: now, ackResult: FleetCommandAckResult.WITHDRAWN },
    });
    return count;
  }

  upsertArtifact(a: Omit<FleetArtifactRecord, 'id' | 'createdAt' | 'expiredAt'>): Promise<FleetArtifactRecord> {
    return this.db.fleetJobArtifact.upsert({
      where: { jobId_kind_leaseEpoch: { jobId: a.jobId, kind: a.kind, leaseEpoch: a.leaseEpoch } },
      create: a,
      update: { storageKey: a.storageKey, sizeBytes: a.sizeBytes, sha256: a.sha256, createdAt: new Date() },
    });
  }

  findArtifact(jobId: string, kind: string, leaseEpoch: number): Promise<FleetArtifactRecord | null> {
    return this.db.fleetJobArtifact.findUnique({ where: { jobId_kind_leaseEpoch: { jobId, kind, leaseEpoch } } });
  }

  findLatestArtifact(jobId: string, kind: string, opts: { includeExpired?: boolean } = {}): Promise<FleetArtifactRecord | null> {
    return this.db.fleetJobArtifact.findFirst({
      where: { jobId, kind, ...(opts.includeExpired ? {} : { expiredAt: null }) },
      orderBy: { leaseEpoch: 'desc' },
    });
  }

  async claimAttribution(jobId: string, now: Date): Promise<boolean> {
    const { count } = await this.db.fleetJob.updateMany({ where: { id: jobId, attributedAt: null }, data: { attributedAt: now } });
    return count === 1;
  }

  /** Name only: the value lands in a PR/MR comment, possibly on a public repo, so never the email. */
  async findUserDisplayName(userId: string): Promise<string | null> {
    const u = await this.db.user.findUnique({ where: { id: userId }, select: { name: true } });
    return u?.name ?? null;
  }

  /** US-002: same contract as findUserDisplayName, for a job an agent requested. */
  async findAgentDisplayName(agentId: string): Promise<string | null> {
    const a = await this.db.agent.findUnique({ where: { id: agentId }, select: { name: true } });
    return a?.name ?? null;
  }

  async copyConfigResult(jobId: string): Promise<void> {
    await this.db.$executeRaw`
      UPDATE "FleetConfigEdit" e SET "result" = j."configResult"
        FROM "FleetJob" j
       WHERE j."id" = ${jobId} AND e."jobId" = j."id"`;
  }
}

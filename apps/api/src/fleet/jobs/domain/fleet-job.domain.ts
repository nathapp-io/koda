import { ConflictAppException } from '../../../common/exceptions/conflict-app.exception';
import type { PhaseAssign, PhaseJobResult } from '../../common/phase-jobs';
import type { ReviewDecision, HandoffRecordFile, ThreadMockRef } from '@nathapp/fleet-protocol';
import type { ChatThreadKind } from '../../common/thread-jobs';
import type { ThreadVariableScope } from '../../common/thread-variables';
import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';
import type { FleetCommandType, FleetJobKind, FleetJobState } from '../../../common/enums';
import type { JobLeftovers, RunnerCapabilities, RunnerDiskUsage, BashMode, RuleOverrideAssign } from '../../common/protocol';
import type { PlacementRunner } from '../placement-rules';
import type { ThreadAssign } from '../../common/thread-jobs';
import type { ThreadMcpServerAssign } from '@nathapp/fleet-protocol';
import type { ConfigJobResult } from '../../common/config-jobs';
import type { AgentDeniedAsk, AgentJobInput, AgentJobResult } from '../../common/agent-jobs';
import type { FlowStep } from '../../flows/flow-steps';

export const FLEET_JOB_REPOSITORY = Symbol('FLEET_JOB_REPOSITORY');

/**
 * operator-actions US-007: how long an operator's restart request stays good for delivery. A request the runner
 * did not take within five minutes is cleared and not sent: by then the runner it was meant for is a different
 * process (or a different problem), and a restart it no longer needs would interrupt whatever it is doing.
 */
export const RESTART_REQUEST_TTL_MS = 5 * 60_000;

/** operator-leftovers US-012: a stop request is delivered only within five minutes of being requested. */
export const LEFTOVER_STOP_TTL_MS = 5 * 60_000;

/** mock-publish: the approved mocks of the worktree a PUBLISH turn addresses, and what it last published. */
export interface PublishMockSource {
  approved: ThreadMockRef[];
  publishedMockSetSha256: string | null;
}

/** Placement resolves forge URLs from configuration, never from persisted clone URLs. */
export type ThreadAssignSource = Omit<ThreadAssign, 'worktrees'> & {
  worktrees?: Array<{
    repoId: string; owner: string; name: string; defaultBranch: string;
    feature: string; baseRef: string; provider: 'github' | 'gitlab'; host?: string;
  }>;
};

/** S6 K3 (US-004): the outcome a FIX job's snapshot may report. */
export type FixOutcome = 'pushed' | 'nothing';

/**
 * US-008 (#370): the summary of the repo rule override a job was assigned — the hash of the override,
 * how many rule files it held and its two modes. The rule bodies stay in the repo's override row; a job
 * records only what it was assigned, never the rules themselves.
 */
export interface JobRuleOverrideSummary {
  sha256: string;
  ruleFiles: number;
  rulesMode: 'merge' | 'replace';
  contextMode: 'append' | 'replace' | null;
}

/** The summary of an override, or null when there is none. */
export function ruleOverrideSummaryOf(override: RuleOverrideAssign | null | undefined): JobRuleOverrideSummary | null {
  if (!override) return null;
  return {
    sha256: override.sha256,
    ruleFiles: override.rules.length,
    rulesMode: override.rulesMode,
    contextMode: override.context ? override.context.mode : null,
  };
}

export type FleetJobPrRulings = { headSha: string; rulings: { rulingId: string; item: string; ruling: string; by: string; at: string }[] }
  | { notSent: 'head-unreadable' | 'pr-not-open' };

export interface FixReady {
  markedReady: boolean;
  readyHeld?: string;
  replied?: number;
  resolved?: number;
}

/** US-004: the `String?` column as the domain value. Anything the runner did not report is null. */
export function fixOutcomeOf(value: string | null | undefined): FixOutcome | null {
  return value === 'pushed' || value === 'nothing' ? value : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isAgentResultStatus(value: unknown): value is AgentJobResult['status'] {
  return value === 'completed' || value === 'failed' || value === 'cancelled' || value === 'timeout';
}

/** US-003: one stored denied ask; null when the row does not hold one of the two shapes nax reports. */
function agentDeniedAskOf(value: unknown): AgentDeniedAsk | null {
  if (!isRecord(value)) return null;
  if (value['kind'] === 'approval') {
    const { tool, summary } = value;
    return typeof tool === 'string' && typeof summary === 'string' ? { kind: 'approval', tool, summary } : null;
  }
  if (value['kind'] === 'question') {
    const { text } = value;
    return typeof text === 'string' ? { kind: 'question', text } : null;
  }
  return null;
}

/** US-003: a stored alias map, or null when the column holds something else (the field is then dropped). */
function agentModelAliasesOf(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const aliases: Record<string, string> = {};
  for (const [key, target] of Object.entries(value)) {
    if (typeof target !== 'string') return null;
    aliases[key] = target;
  }
  return aliases;
}

/**
 * US-003: the `Json?` agent input column as the domain value — `name` and `task` are what make it an input, and the
 * optional fields are kept only when they hold the type this app writes. A stored value the guard does not recognise
 * is absent (null), never an unchecked assertion: the column is JSON no schema constrains.
 */
export function agentInputOf(value: unknown): AgentJobInput | null {
  if (!isRecord(value)) return null;
  const { name, task, model, modelAliases, timeoutSec } = value;
  if (typeof name !== 'string' || name.length === 0 || typeof task !== 'string') return null;
  const input: AgentJobInput = { name, task };
  if (typeof model === 'string') input.model = model;
  const aliases = agentModelAliasesOf(modelAliases);
  if (aliases !== null) input.modelAliases = aliases;
  if (typeof timeoutSec === 'number' && Number.isInteger(timeoutSec)) input.timeoutSec = timeoutSec;
  return input;
}

/**
 * US-003: the `Json?` agent result column as the domain value. Every field the runner's reader always sends is
 * required — the result is reported as a whole — and a stored value missing one of them is absent, not a partial
 * result a client would have to interpret.
 */
export function agentResultOf(value: unknown): AgentJobResult | null {
  if (!isRecord(value)) return null;
  const { status, output, truncated, deniedAsks, deniedAsksTruncated, model, costUsd } = value;
  if (!isAgentResultStatus(status)) return null;
  if (typeof output !== 'string' || typeof truncated !== 'boolean' || typeof deniedAsksTruncated !== 'boolean') return null;
  if (!Array.isArray(deniedAsks)) return null;
  const asks: AgentDeniedAsk[] = [];
  for (const stored of deniedAsks) {
    const ask = agentDeniedAskOf(stored);
    if (ask === null) return null;
    asks.push(ask);
  }
  const result: AgentJobResult = { status, output, truncated, deniedAsks: asks, deniedAsksTruncated };
  if (typeof model === 'string') result.model = model;
  if (typeof costUsd === 'string') result.costUsd = costUsd;
  return result;
}

/** createJob hit the partial unique index on active (repoId, feature) (spec §6.4). */
export class DuplicateActiveJobError extends Error {
  constructor() {
    super('an active job already exists for this repo and feature');
  }
}

/** Missions: the phase already has its job (`FleetJob.missionPhaseId` is unique). */
export class DuplicatePhaseJobError extends ConflictAppException {
  constructor() {
    super({}, 'fleet.phaseJobExists');
  }
}

/** Missions: one review key may be dispatched only once, including after its job ends. */
export class DuplicateMissionReviewError extends ConflictAppException {
  constructor() { super({}, 'fleet.missionReviewExists'); }
}

/** S1b §1.2: one PRD user story as the runner reported it. */
export interface FleetJobStory {
  id: string;
  title: string;
  status: string;
  attempts: number;
  dependsOn: string[];
}

/** S2b (j) §1.3: nax post-run stage statuses, as nax wrote them (at most 32 printable ASCII each).
 *  `workflowStep` is nax's workflow step (`status.json` `workflow.step`, US-003). */
export interface FleetJobPostRun {
  acceptance?: string;
  regression?: string;
  finish?: string;
  workflowStep?: string;
}

export interface FleetJobWorkflowItem {
  id: string;
  kind: string;
  issue: string;
  severity: string | null;
  file: string | null;
  line: number | null;
  suggestion: string | null;
}

export interface FleetJobWorkflow {
  runId: string;
  outcome: 'ready' | 'draft' | 'local-only';
  workflowPassed: boolean;
  reasons: string[];
  openItems: FleetJobWorkflowItem[];
}

export interface FleetJobRecord {
  id: string;
  projectId: string;
  repoId: string;
  ref: string;
  command: FleetJobKind;
  feature: string;
  planFrom: string | null;
  reviewDecisions?: ReviewDecision[] | null;
  prRulings?: FleetJobPrRulings | null;
  profiles: string[];
  /** Decimal as string. */
  maxCostUsd: string;
  bashMode: BashMode;
  approvalTimeoutSec: number;
  selectorLabels: string[];
  pinnedRunnerId: string | null;
  runnerId: string | null;
  runnerBootId: string | null;
  leaseEpoch: number;
  state: FleetJobState;
  stateReason: string | null;
  requestedById: string;
  /** US-002: who requested the job — a user, or an agent that dispatched it. Absent on records written before there were agent requesters. */
  requestedByType?: 'USER' | 'AGENT';
  queuedAt: Date;
  assignedAt: Date | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  cancelRequestedAt: Date | null;
  /** US-002: principal who requested cancellation; absent on rows predating the migration. */
  cancelRequestedById?: string | null;
  /** US-002: principal type who requested cancellation. */
  cancelRequestedByType?: string | null;
  naxRunId: string | null;
  naxLogRunId: string | null;
  naxCostRunId: string | null;
  progress: unknown;
  currentStoryId: string | null;
  currentPhase: string | null;
  /** Decimal as string. */
  costSpentUsd: string;
  /** Decimal as string. Spend of earlier attempts, added by requeue (S1b §2.1). */
  costCarriedUsd: string;
  /** First RUNNING; never cleared. The job's budget window (S1b §2.1). */
  firstStartedAt: Date | null;
  /** Why the server asked for the cancel (`budget:<policyId>`); becomes stateReason (plan D156). */
  cancelReason: string | null;
  /** The schedule that dispatched the job (S1b §3.1); null for a manual job or after the schedule was deleted. */
  scheduleId: string | null;
  /** Only list queries include the relation count. */
  ticketCount?: number;
  /** Ticks absorbed while this job sat QUEUED (S1b §3.2). */
  coalescedCount: number;
  /** Set once when this job's end was counted against its schedule (S1b §3.3, plan D195/D196). */
  scheduleCountedAt: Date | null;
  lastHeartbeatAt: Date | null;
  finishResult: string | null;
  escalationReason: string | null;
  exitCode: number | null;
  resultBranch: string | null;
  resultSha: string | null;
  resultPrUrl: string | null;
  /** attention-resolved-failures US-001: the pull request state the refresher last read (open | merged | closed); null when never read. */
  prState?: string | null;
  /** US-001: when the refresher last read this job's pull request. */
  prRefreshedAt?: Date | null;
  /** US-001: when someone dismissed this failure; null while it still needs attention. */
  attentionDismissedAt?: Date | null;
  /** US-001: who dismissed it — a User or an Agent id, and which. */
  attentionDismissedById?: string | null;
  attentionDismissedByType?: string | null;
  wipPush: string | null;
  stories: FleetJobStory[] | null;
  storiesTruncated: boolean;
  /** S2b (j): replaced by each snapshot that carries it; cleared on requeue (D427). */
  postRun: FleetJobPostRun | null;
  workflow: FleetJobWorkflow | null;
  /** S3 §3 (D475): a config job's result from its snapshots; cleared on requeue. Null for nax jobs. */
  configResult: ConfigJobResult | null;
  /** S6 K3 (US-004): a FIX job's pushed/nothing outcome, mirrored from its snapshots; cleared on requeue. */
  fixOutcome?: FixOutcome | null;
  fixReady?: FixReady | null;
  /** US-003: an AGENT job's immutable dispatch input, and the latest attempt's result (cleared on requeue). */
  agentInput?: AgentJobInput | null;
  agentResult?: AgentJobResult | null;
  /** Missions: a PHASE job's immutable assignment, and the latest attempt's result (cleared on requeue). */
  phaseInput?: PhaseAssign | null;
  phaseResult?: PhaseJobResult | null;
  /** Missions: the mission and phase row a PHASE job was dispatched for; a phase has one job. */
  missionId?: string | null;
  missionPhaseId?: string | null;
  missionReviewKey?: string | null;
  /**
   * US-003: the record of the chat run a handoff RUN took over. It is sent with the ASSIGN, so the
   * runner can restore it; null for every other job.
   */
  handoff?: HandoffRecordFile[] | null;
  /**
   * US-008 (#370): the summary of the repo rule override this job was assigned. Absent (or null) means the job
   * was assigned without one: a repo with no override, or a command that never carries one.
   */
  ruleOverride?: JobRuleOverrideSummary | null;
  /**
   * US-004: the flow this job runs and the step it is, written in the same insert that creates it (or, for a job
   * adopted afterwards, by `adoptForFlow`). Both are null for a job no flow owns.
   */
  flowId?: string | null;
  flowStep?: string | null;
  /**
   * US-001: the flow feature this job belongs to. A flow's jobs are read per feature, so a job of a
   * later feature never answers for the feature that is running.
   */
  flowFeatureId?: string | null;
  threadId: string | null;
  /**
   * thread-pipeline-awareness US-003: the thread whose turn or buttons started the job. No foreign key and no
   * binding — the job is never tied to the thread (unlike `threadId`, which a THREAD job serves and which locks the
   * thread idle), so the thread only hears how the job ended. Null when it came from somewhere with no thread.
   */
  originThreadId?: string | null;
  eventSeq: number;
  ackedRunnerSeq: number;
  attributedAt: Date | null;
  updatedAt: Date;
}

export interface NewFleetJob {
  projectId: string;
  repoId: string;
  ref: string;
  command: FleetJobKind;
  feature: string;
  planFrom: string | null;
  reviewDecisions?: ReviewDecision[] | null;
  prRulings?: FleetJobPrRulings | null;
  profiles: string[];
  maxCostUsd: string;
  bashMode: BashMode;
  approvalTimeoutSec: number;
  selectorLabels: string[];
  pinnedRunnerId: string | null;
  requestedById: string;
  /** US-002: stored as 'USER' when absent; `FleetJobsService.dispatch` and `ConfigJobsService` set it from the action context. */
  requestedByType?: 'USER' | 'AGENT';
  threadId?: string | null;
  /** thread-pipeline-awareness US-003: the thread whose turn or buttons started the job (never binds it). */
  originThreadId?: string | null;
  scheduleId?: string | null;
  agentInput?: AgentJobInput | null;
  /** Missions: set for a PHASE job only, from `FleetJobsService.dispatch`'s `opts.phase`. */
  phaseInput?: PhaseAssign | null;
  missionId?: string | null;
  missionPhaseId?: string | null;
  missionReviewKey?: string | null;
  /** US-003: a handoff RUN job's record, written with the job and sent with the ASSIGN. */
  handoff?: HandoffRecordFile[] | null;
  /** US-004: a flow step's job carries the flow and its step from the insert, so a tick after a crash still sees it. */
  flowId?: string | null;
  flowStep?: string | null;
  /** US-001: the flow feature the job belongs to, written with the flow link. */
  flowFeatureId?: string | null;
}

type Mutable =
  | 'state' | 'stateReason' | 'runnerId' | 'runnerBootId' | 'assignedAt' | 'startedAt' | 'finishedAt'
  | 'cancelRequestedAt' | 'cancelRequestedById' | 'cancelRequestedByType' | 'naxRunId' | 'naxLogRunId' | 'naxCostRunId' | 'progress' | 'currentStoryId'
  | 'currentPhase' | 'costSpentUsd' | 'costCarriedUsd' | 'firstStartedAt' | 'cancelReason' | 'lastHeartbeatAt'
  | 'finishResult' | 'escalationReason' | 'exitCode' | 'workflow'
  | 'resultBranch' | 'resultSha' | 'resultPrUrl' | 'wipPush' | 'stories' | 'storiesTruncated' | 'postRun' | 'ackedRunnerSeq'
  // attention-resolved-failures US-001: the PR state the refresher writes, and the dismissal US-005/US-006 write and undo.
  | 'prState' | 'prRefreshedAt' | 'attentionDismissedAt' | 'attentionDismissedById' | 'attentionDismissedByType'
  | 'configResult' | 'fixOutcome' | 'fixReady' | 'prRulings' | 'agentResult' | 'phaseResult' | 'originThreadId'
  // A retried flow step gets what is left of its flow's cap, and its time starts again.
  | 'maxCostUsd' | 'queuedAt';

/** Columns a transition, snapshot or requeue may change. `bumpEpoch` adds one to leaseEpoch (plan D4). */
export type FleetJobPatch = Partial<Pick<FleetJobRecord, Mutable>> & { bumpEpoch?: boolean };

export const RUN_GROUPS = ['active', 'attention'] as const;
export const RUN_LINKS = ['schedule', 'thread', 'ticket'] as const;

export interface FleetJobFilters {
  group?: typeof RUN_GROUPS[number];
  linked?: typeof RUN_LINKS[number];
  projectId: string;
  state?: string;
  repoId?: string;
  runnerId?: string;
  requestedById?: string;
  feature?: string;
  scheduleId?: string;
}

export interface FleetJobEventRecord {
  id: string;
  jobId: string;
  seq: number;
  leaseEpoch: number;
  runnerSeq: number | null;
  type: string;
  payload: unknown;
  createdAt: Date;
}

export interface FleetCommandRecord {
  id: string;
  runnerId: string;
  jobId: string;
  type: FleetCommandType;
  leaseEpoch: number;
  payload: unknown;
  createdAt: Date;
  deliveredAt: Date | null;
  ackedAt: Date | null;
  ackResult: string | null;
}

export interface FleetArtifactRecord {
  id: string;
  jobId: string;
  leaseEpoch: number;
  kind: string;
  storageKey: string;
  sizeBytes: bigint;
  sha256: string;
  createdAt: Date;
  /** S2a §5: retention deleted the file; the row stays. */
  expiredAt: Date | null;
}

export interface FleetRepoRef {
  id: string;
  projectId: string;
  provider: 'github' | 'gitlab';
  owner: string;
  name: string;
  defaultBranch: string;
  githubInstallationId: bigint | null;
  /**
   * US-003: the host the repo lives on. A GitLab repo names its own host (the same owner and name
   * can exist on two GitLab hosts), so the clone url and the credential target follow it.
   */
  host?: string;
  fixTrustDetectedChecks?: boolean;
  /** GitLab write-token identity, projected without either encrypted token. */
  gitlabWriteUser?: { id: number; username: string } | null;
  /** FIX override: skip the default-branch protection check before minting FIX write credentials. */
  fixAllowUnprotected?: boolean;
}

export interface ActiveJobRef {
  runnerId: string;
  repoId: string;
  command?: string;
  projectId: string;
  bashMode: string;
}

export type PlacementRunnerRow = PlacementRunner & { bootId: string };

/**
 * US-004: the QUEUED candidates one fill may take. The kind and the pin are SQL predicates, so a page is filled with
 * jobs this runner can hold instead of jobs it can never take (pinned elsewhere, the other kind, a deleted project).
 */
export interface QueuedScanFilter {
  runnerId: string;
  threads: boolean;
}

/** US-004: one row of the QUEUED scan — the lock target, and the keyset cursor `(queuedAt, id)`. */
export interface QueuedCursor {
  id: string;
  queuedAt: Date;
}

/** A scanned row with what a fill reads for a whole page at once, before it locks any job. */
export interface QueuedCandidate extends QueuedCursor {
  command: string;
  projectId: string;
  repoId: string;
}

export interface ProjectWebSettings {
  webEnabled: boolean;
  webSearchBackend: string | null;
  webSearchBaseUrl: string | null;
}

/** Non-secret MCP settings carried in a native SESSION ASSIGN. */
export interface ProjectMcpForAssign {
  /**
   * thread-mcp US-002: an `sse` server's entry carries `transport: 'sse'`; an `http` one carries no `transport`,
   * because absent means streamable HTTP to every reader.
   */
  servers: ThreadMcpServerAssign[];
  privateHosts: string[];
}

/**
 * attention-resolved-failures branch fix B2: the identity of one refresh read — the job row and the attempt
 * (`leaseEpoch`) the pull request was read for. A requeue bumps `leaseEpoch`, so a failed retry of the same job
 * is a different attempt and the older read must not write onto it.
 */
export interface JobPrAttempt {
  id: string;
  leaseEpoch: number;
}

export interface RefreshableJobPr extends JobPrAttempt {
  prNumber: number;
  prState: string | null;
  repo: {
    id: string;
    projectId: string;
    provider: 'github' | 'gitlab';
    owner: string;
    name: string;
    githubInstallationId: bigint | null;
    host: string;
  };
}

export interface IFleetJobRepository {
  findRefreshableJobPrs(limit: number): Promise<RefreshableJobPr[]>;
  /** Stores PR state and attempt time only while each job is still failed in the attempt that was read. */
  setJobPrState(attempts: readonly JobPrAttempt[], prState: string): Promise<number>;
  /** Stores an attempt time only while each job is still failed in the attempt that was read. */
  touchJobPrRefresh(attempts: readonly JobPrAttempt[]): Promise<void>;
  findRepo(repoId: string): Promise<FleetRepoRef | null>;
  findProjectWeb(projectId: string): Promise<ProjectWebSettings | null>;
  /** Enabled project MCP servers and the instance host allowlist, read only for eligible native SESSION turns. */
  findProjectMcp(projectId: string): Promise<ProjectMcpForAssign>;
  /**
   * US-008 (#370): the repo's stored rule override, with its rule bodies, as the ASSIGN carries it. Null when
   * the repo has no override. Read at assignment time, inside the placement transaction.
   */
  findRuleOverride(repoId: string): Promise<RuleOverrideAssign | null>;
  /**
   * US-008 (#370): records the summary of the rule override a job was assigned, or clears it (null) when the
   * job was assigned without one. The summary is what the job page shows; the rules themselves stay in the
   * repo's override row.
   */
  setRuleOverrideSummary(jobId: string, summary: JobRuleOverrideSummary | null): Promise<void>;
  /**
   * 1c-b-D7: the project's repositories in the anchor order (`createdAt` ascending, ties by `id` ascending), at most
   * 60 (`PROJECT_CODE_LIMITS.maxRepos + maxUnavailable`), for a PROJECT session's ASSIGN and the token fence.
   */
  findProjectRepos(projectId: string): Promise<FleetRepoRef[]>;
  /**
   * thread-grow-in-place (branch fix B5): one repository of the project by `owner/name`, with no cap — an open
   * names any repository the project holds, not only the ones the bounded mirror listing carries.
   */
  findProjectRepoByName(projectId: string, owner: string, name: string): Promise<FleetRepoRef | null>;
  /** @throws DuplicateActiveJobError, DuplicatePhaseJobError */
  createJob(data: NewFleetJob): Promise<FleetJobRecord>;
  findActiveJobId(repoId: string, feature: string): Promise<string | null>;
  /** Missions: whether the phase already has its job. */
  hasPhaseJob(missionPhaseId: string): Promise<boolean>;
  hasMissionReviewJob(key: string): Promise<boolean>;
  /** Oldest REVIEW job for this PR feature created within the inclusive claim-dispatch window. */
  findReviewJobIdBetween(repoId: string, prNumber: number, from: Date, to: Date): Promise<string | null>;
  /** Lock a thread row and return whether it has no active jobs; call inside the dispatch transaction. */
  lockIdleThread(threadId: string): Promise<boolean>;
  /**
   * US-008 (review finding 4): takes the project's row lock and answers whether the project is still live.
   *
   * Call inside the job insertion transaction. Other dispatches share the lock, while a project soft delete
   * must wait until all their inserts have committed.
   */
  lockLiveProject(projectId: string): Promise<boolean>;
  findById(id: string): Promise<FleetJobRecord | null>;
  /**
   * US-004: links an existing job to a flow step — one conditional UPDATE that only matches a job whose `flowId`
   * is still null, so a job another flow already owns is left untouched. True when this call set the fields.
   * US-001: the flow feature is written in the same update, so an adopted job is scoped like a dispatched one.
   */
  adoptForFlow(jobId: string, flowId: string, flowFeatureId: string, step: FlowStep): Promise<boolean>;
  /** Takes a job out of its flow when that flow is STOPPED; any other job is left as it is. Call under the job's lock. */
  detachFromStoppedFlow(jobId: string): Promise<void>;
  /** SELECT … FOR UPDATE (inside txManager.run). With skipLocked, null when another transaction holds the row. */
  lockById(id: string, opts?: { skipLocked?: boolean }): Promise<FleetJobRecord | null>;
  findPage(filters: FleetJobFilters, page: IPageOption): Promise<IPageResult<FleetJobRecord>>;
  /** Spec §6.1. New leaseEpoch, or null when the job was no longer QUEUED. Resets ackedRunnerSeq. */
  casAssign(jobId: string, runnerId: string, runnerBootId: string, now: Date): Promise<number | null>;
  update(id: string, patch: FleetJobPatch): Promise<FleetJobRecord>;
  /**
   * US-004: one keyset page of QUEUED jobs this runner can take — its own non-thread work, or its thread turns —
   * oldest first (`queuedAt`, then `id`). A soft-deleted project's jobs are never candidates. `after` continues from
   * the last row of the previous page.
   */
  findQueuedPage(filter: QueuedScanFilter, limit: number, after: QueuedCursor | null): Promise<QueuedCandidate[]>;
  /**
   * Review P2 (US-001): ids of the project's unstarted jobs — QUEUED and ASSIGNED, with no cancel
   * requested — oldest first (`queuedAt`, then `id`), at most `limit`. A soft-deleted project never
   * starts them, so they are the ones a project delete ends on the server.
   */
  findProjectUnstartedIds(projectId: string, limit: number): Promise<string[]>;
  findRunnerHeld(runnerId: string): Promise<FleetJobRecord[]>;
  /**
   * US-003: the flow's live jobs — QUEUED, ASSIGNED and RUNNING, in job-id order. UPLOADING is deliberately
   * excluded (a finished step's upload is left to complete), as is every terminal state.
   */
  findFlowLiveJobs(flowId: string): Promise<FleetJobRecord[]>;
  /** Missions: the mission's QUEUED, ASSIGNED and RUNNING jobs, in job-id order. */
  findMissionLiveJobs(missionId: string): Promise<FleetJobRecord[]>;
  /** Jobs held by a runner whose lastSeenAt is before the cutoff. */
  findSilentHeldIds(runnerSeenBefore: Date): Promise<string[]>;
  /**
   * Updates lastSeenAt and the reported fields (worktree-cleanup US-003 adds the housekeeping report's disk
   * measurement, operator-leftovers US-009 the leftover report and the time of its sync); returns the boot id, the
   * enabled snapshot and the capabilities in force after this sync — the reported ones, or those already stored
   * when the request carries none — or null if the runner is gone.
   */
  recordRunnerSync(runnerId: string, s: { now: Date; bootId: string; daemonVersion: string; protocolVersion: number; capabilities?: RunnerCapabilities; diskUsage?: RunnerDiskUsage; leftovers?: JobLeftovers[] }): Promise<{ previousBootId: string; enabled: boolean; capabilities?: RunnerCapabilities } | null>;
  /**
   * US-005: whether the runner has an operator re-probe request waiting. Read by the idle long poll's
   * ready predicate, so a request wakes a waiting sync instead of waiting out the poll.
   */
  hasPendingReprobe(runnerId: string): Promise<boolean>;
  /**
   * US-005: takes the runner's pending re-probe request in one conditional UPDATE. True when this call
   * cleared it, so two concurrent syncs deliver one request exactly once; false when there was none.
   */
  takeReprobeRequest(runnerId: string): Promise<boolean>;
  /**
   * operator-actions US-007: whether the runner has an operator restart request waiting that is still within
   * `RESTART_REQUEST_TTL_MS` of `now` and was made for the boot the runner runs now. Read by the idle long poll's
   * ready predicate, so a request wakes a waiting sync instead of waiting out the poll. A request older than that,
   * or one made for a boot the runner left, answers false: it is cleared by the take that follows and never sent.
   */
  hasPendingRestart(runnerId: string, now: Date): Promise<boolean>;
  /** operator-leftovers US-012: true only while an enabled runner has a fresh stop request. */
  hasPendingLeftoverStop(runnerId: string, now: Date): Promise<boolean>;
  /** Atomically clears the stop request; ids are returned only for an enabled runner and fresh request. */
  takeLeftoverStops(runnerId: string, now: Date): Promise<string[]>;
  /**
   * operator-actions US-007: takes the runner's pending restart request, clearing `restartRequestedAt` and the boot
   * it was made for in one conditional statement. True only for a request at most `RESTART_REQUEST_TTL_MS` old and
   * made for the boot the runner runs now, so two concurrent syncs deliver one request exactly once; an older
   * request, and one whose boot was replaced, is cleared and answers false.
   *
   * `bootId` is the boot of the sync that is taking, when the caller knows it (`SyncService` always does). With it
   * the same statement leaves the row untouched whenever the stored boot is another one: a request created for boot
   * B is answered to a request of boot B only, so a poll of boot A that was still open cannot consume it (review B2).
   * Without it the take compares the request with the boot stored on the row, as the spec's two-argument call does.
   */
  takeRestartRequest(runnerId: string, now: Date, bootId?: string): Promise<boolean>;

  findPlacementRunners(ids?: readonly string[]): Promise<PlacementRunnerRow[]>;
  /** Locks runner rows in id order (all when ids is undefined); returns the locked ids. */
  lockRunners(ids?: readonly string[]): Promise<string[]>;
  findActiveLoads(runnerIds: readonly string[]): Promise<ActiveJobRef[]>;
  findThreadAssign(jobId: string): Promise<ThreadAssignSource | null>;
  /** mock-publish: what a PUBLISH turn's ASSIGN plans its mocks from; null when the turn addresses no live worktree. */
  findPublishMockSource(jobId: string): Promise<PublishMockSource | null>;
  /** mock-publish: what this assignment of a PUBLISH turn did about the mocks, under its lease epoch. */
  recordTurnMockSet(jobId: string, record: { leaseEpoch: number; sha256: string | null; sent: boolean }): Promise<void>;
  hasThreadWorktree(threadId: string, repoId: string): Promise<boolean>;
  /** Minimal scope projection for the per-repository read-only token fence. */
  findThreadTokenScope(jobId: string): Promise<{ threadId: string; kind: ChatThreadKind; action: string } | null>;
  /**
   * US-006: the credential scope of a THREAD job — the thread's own project and repo. A PROJECT or
   * WORKSPACE thread has no repo scope (null), so its project key answers; null when the job has no turn.
   */
  findThreadCredentialScope(jobId: string): Promise<{ projectId: string; repoId: string | null } | null>;
  /**
   * What decides whether a thread session is given job variables, and the scope they are read in: the turn's action
   * and its thread as it is now. `repoId` is null unless the thread is a REPO thread. Null when the job has no turn.
   */
  findThreadVariableScope(jobId: string): Promise<ThreadVariableScope | null>;
  pinThreadRunner(threadId: string, runnerId: string): Promise<void>;

  /** Takes the next server seq from FleetJob.eventSeq (row-locked by the increment). */
  appendEvent(jobId: string, event: { leaseEpoch: number; runnerSeq: number | null; type: string; payload: unknown }): Promise<FleetJobEventRecord>;
  findRunnerEvents(jobId: string, leaseEpoch: number, runnerSeqs: readonly number[]): Promise<FleetJobEventRecord[]>;
  /** Runner events of the epoch with runnerSeq > after, ascending by runnerSeq. */
  findRunnerEventsAfter(jobId: string, leaseEpoch: number, afterRunnerSeq: number): Promise<FleetJobEventRecord[]>;
  findEventPage(jobId: string, page: IPageOption): Promise<IPageResult<FleetJobEventRecord>>;

  createCommand(command: { runnerId: string; jobId: string; type: FleetCommandType; leaseEpoch: number; payload: object; mockSetUnsentSha256?: string }): Promise<FleetCommandRecord>;
  /** Unacked commands for the runner, oldest first. */
  findPendingCommands(runnerId: string): Promise<FleetCommandRecord[]>;
  markDelivered(ids: readonly string[], now: Date): Promise<void>;
  findCommand(id: string): Promise<FleetCommandRecord | null>;
  /** Conditionally acknowledges a pending command; false means another ack/withdrawal already won. */
  ackCommand(id: string, result: string, now: Date): Promise<boolean>;
  findPendingCommand(filter: { jobId: string; type: FleetCommandType; runnerId?: string; leaseEpoch?: number }): Promise<FleetCommandRecord | null>;
  /** Plan D4: marks the job's pending non-ABANDON commands withdrawn; returns how many. With `types`, only those types (plan D263: RUNNING -> UPLOADING). */
  withdrawPendingCommands(jobId: string, now: Date, opts?: { types?: readonly FleetCommandType[] }): Promise<number>;

  upsertArtifact(artifact: Omit<FleetArtifactRecord, 'id' | 'createdAt' | 'expiredAt'>): Promise<FleetArtifactRecord>;
  findArtifact(jobId: string, kind: string, leaseEpoch: number): Promise<FleetArtifactRecord | null>;
  /** Newest attempt's artifact; unexpired only unless `includeExpired` (S2a D341). */
  findLatestArtifact(jobId: string, kind: string, opts?: { includeExpired?: boolean }): Promise<FleetArtifactRecord | null>;

  /** Plan D19: sets attributedAt when still null; true when this call claimed it. */
  claimAttribution(jobId: string, now: Date): Promise<boolean>;
  findUserDisplayName(userId: string): Promise<string | null>;
  /** US-002: the requesting agent's name (its `name`), for a PR attribution comment of an agent-requested job. */
  findAgentDisplayName(agentId: string): Promise<string | null>;
  /** S3 §3 (D475): FleetConfigEdit.result := FleetJob.configResult for this job; no-op without an edit row. Inside the terminal transition. */
  copyConfigResult(jobId: string): Promise<void>;
}

import type { ReviewDecision } from '@nathapp/fleet-protocol';
import { jobFeatureFor } from '../../common/readable-thread';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { BashMode } from '../../common/protocol';
import { FleetJobTicketDto } from '../../tickets/dto/ticket-fleet-job.dto';
import { FleetJobConfigEditDto } from '../../repo-config/dto/config-edit.dto';
import type { FleetJobRecord, FleetJobWorkflow, FleetJobWorkflowItem, FixOutcome, FixReady, JobRuleOverrideSummary } from '../domain/fleet-job.domain';
import type { AgentJobInput, AgentJobResult } from '../../common/agent-jobs';
import type { MisfitReason } from '../placement-rules';

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const STATES = ['QUEUED', 'ASSIGNED', 'RUNNING', 'UPLOADING', 'COMPLETED', 'FAILED', 'ESCALATED', 'CRASHED', 'CANCELLED'];

export class FleetJobStoryDto {
  @ApiProperty() declare id: string;
  @ApiProperty() declare title: string;
  @ApiProperty({ description: "nax's story status (pending, in-progress, passed, failed, ...)" }) declare status: string;
  @ApiProperty() declare attempts: number;
  @ApiProperty({ type: [String] }) declare dependsOn: string[];
}

/** S2b (j) §1.3: nax post-run stage statuses, passed through (pending/running/passed/failed/skipped/not-run, ...).
 *  `workflowStep` is nax's workflow step (`status.json` `workflow.step`, US-003). */
export class FleetJobPostRunDto {
  @ApiPropertyOptional({ maxLength: 32 }) declare acceptance?: string;
  @ApiPropertyOptional({ maxLength: 32 }) declare regression?: string;
  @ApiPropertyOptional({ maxLength: 32 }) declare finish?: string;
  @ApiPropertyOptional({ maxLength: 32 }) declare workflowStep?: string;
}

export class FleetJobWorkflowItemDto implements FleetJobWorkflowItem {
  @ApiProperty() declare id: string;
  @ApiProperty() declare kind: string;
  @ApiProperty() declare issue: string;
  @ApiProperty({ type: String, nullable: true }) declare severity: string | null;
  @ApiProperty({ type: String, nullable: true }) declare file: string | null;
  @ApiProperty({ type: Number, nullable: true }) declare line: number | null;
  @ApiProperty({ type: String, nullable: true }) declare suggestion: string | null;
}

export class FleetJobWorkflowDto implements FleetJobWorkflow {
  @ApiProperty() declare runId: string;
  @ApiProperty({ enum: ['ready', 'draft', 'local-only'] }) declare outcome: FleetJobWorkflow['outcome'];
  @ApiProperty() declare workflowPassed: boolean;
  @ApiProperty({ type: [String] }) declare reasons: string[];
  @ApiProperty({ type: [FleetJobWorkflowItemDto] }) declare openItems: FleetJobWorkflowItemDto[];
}

/**
 * US-008 (#370): the summary of the repo rule override a job was assigned — the hash, the number of rule
 * files and the two modes. The rule bodies stay on the repo; a job records only what it was assigned.
 */
export class JobRuleOverrideSummaryDto {
  @ApiProperty() declare sha256: string;
  @ApiProperty() declare ruleFiles: number;
  @ApiProperty({ enum: ['merge', 'replace'] }) declare rulesMode: 'merge' | 'replace';
  @ApiPropertyOptional({ type: String, nullable: true, enum: ['append', 'replace'] }) declare contextMode: 'append' | 'replace' | null;
}

export class FleetJobDto {
  @ApiPropertyOptional({ type: 'array', nullable: true, description: 'Dispatch-time REVIEW decisions. Null for old jobs, other commands and list pages.', items: {
    type: 'object', required: ['id', 'statement'], properties: { id: { type: 'string' }, statement: { type: 'string' }, source: { type: 'string' } },
  } })
  declare reviewDecisions: ReviewDecision[] | null;
  @ApiProperty() declare id: string;
  @ApiProperty() declare projectId: string;
  @ApiProperty() declare repoId: string;
  @ApiProperty() declare ref: string;
  @ApiProperty({ enum: ['RUN', 'PLAN', 'CONFIG_EDIT', 'CONFIG_DRIFT', 'THREAD', 'REVIEW', 'FIX', 'AGENT', 'PHASE'] }) declare command: 'RUN' | 'PLAN' | 'CONFIG_EDIT' | 'CONFIG_DRIFT' | 'THREAD' | 'REVIEW' | 'FIX' | 'AGENT' | 'PHASE';
  @ApiProperty() declare feature: string;
  @ApiPropertyOptional({ type: String, nullable: true }) declare planFrom: string | null;
  @ApiProperty({ type: [String] }) declare profiles: string[];
  @ApiProperty({ type: String, description: 'Decimal as string' }) declare maxCostUsd: string;
  @ApiProperty({ enum: ['raw', 'gated', 'escalate'] }) declare bashMode: BashMode;
  @ApiProperty({ minimum: 30, maximum: 3600, description: 'S1.5: seconds a bash ask waits; used only when bashMode is not raw' })
  declare approvalTimeoutSec: number;
  @ApiProperty({ description: 'S1.5: pending bash approvals of this job' })
  declare pendingApprovals: number;
  @ApiProperty({ type: [String] }) declare selectorLabels: string[];
  @ApiPropertyOptional({ type: String, nullable: true }) declare pinnedRunnerId: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare runnerId: string | null;
  @ApiProperty() declare leaseEpoch: number;
  @ApiProperty({ enum: STATES }) declare state: string;
  @ApiPropertyOptional({ type: String, nullable: true }) declare stateReason: string | null;
  @ApiProperty() declare requestedById: string;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Display name of the requester; null when the user or agent no longer exists' })
  declare requesterName: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'ID of the thread the job was dispatched from; null when the thread has no resolvable title' })
  declare threadId: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Title of the thread the job was dispatched from; null when the job has no thread or the thread was deleted' })
  declare threadTitle: string | null;
  @ApiProperty() declare queuedAt: string;
  @ApiPropertyOptional({ type: String, nullable: true }) declare assignedAt: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare startedAt: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare finishedAt: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare cancelRequestedAt: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'When a person dismissed this failure from the attention list; null while it still needs attention (attention-resolved-failures US-005)' })
  declare attentionDismissedAt: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Display name of the user or agent who dismissed this failure; null when not dismissed or the dismisser no longer exists' })
  declare attentionDismissedByName: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare naxRunId: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare naxLogRunId: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare naxCostRunId: string | null;
  @ApiPropertyOptional({ type: Object, nullable: true }) declare progress: unknown;
  @ApiPropertyOptional({ type: String, nullable: true }) declare currentStoryId: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare currentPhase: string | null;
  @ApiProperty({ type: String, description: 'Decimal as string' }) declare costSpentUsd: string;
  @ApiPropertyOptional({ type: String, nullable: true }) declare lastHeartbeatAt: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare finishResult: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare escalationReason: string | null;
  @ApiPropertyOptional({ type: Number, nullable: true }) declare exitCode: number | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare resultBranch: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare resultSha: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare resultPrUrl: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'pushed | none | failed:<reason> (S1b §1.1)' }) declare wipPush: string | null;
  @ApiPropertyOptional({ enum: ['pushed', 'nothing'], type: String, nullable: true, description: "A FIX job's outcome, mirrored from its snapshots (US-004)" })
  declare fixOutcome: FixOutcome | null;
  @ApiPropertyOptional({ type: Object, nullable: true, description: 'A FIX job’s ready result; null until reported.' })
  declare fixReady: FixReady | null;
  @ApiPropertyOptional({ type: Object, nullable: true, description: "An AGENT job's immutable dispatch input (name, task, model?, modelAliases?, timeoutSec?). Null for every other command." })
  declare agent: AgentJobInput | null;
  @ApiPropertyOptional({ type: Object, nullable: true, description: "An AGENT job's latest attempt result (status, output, truncated, deniedAsks, deniedAsksTruncated, costUsd?). Null until the runner reports one, and after a requeue." })
  declare agentResult: AgentJobResult | null;
  @ApiPropertyOptional({ type: [FleetJobStoryDto], nullable: true, description: 'PRD stories in PRD order (S1b §1.2). Null on list pages (D149).' }) declare stories: FleetJobStoryDto[] | null;
  @ApiProperty({ description: 'True when the runner cut the story list to fit (S1b §1.2)' }) declare storiesTruncated: boolean;
  @ApiPropertyOptional({ type: FleetJobPostRunDto, nullable: true, description: 'nax post-run stage statuses (S2b (j)). Null when unknown and on list pages (D433).' })
  declare postRun: FleetJobPostRunDto | null;
  @ApiPropertyOptional({ type: FleetJobWorkflowDto, nullable: true, description: 'nax workflow result. Null on list pages.' })
  declare workflow: FleetJobWorkflowDto | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'The schedule that dispatched the job (S1b §3.1)' }) declare scheduleId: string | null;
  @ApiProperty({ description: 'Schedule ticks absorbed into this job while it sat queued (S1b §3.2)' }) declare coalescedCount: number;
  @ApiPropertyOptional({ type: [FleetJobTicketDto], nullable: true, description: 'Linked tickets (fleet C9 §2.2). Null on list pages (D460).' })
  declare tickets: FleetJobTicketDto[] | null;
  @ApiPropertyOptional({ type: Number, description: 'Number of linked tickets on run history rows' })
  declare ticketCount?: number;
  @ApiPropertyOptional({ type: FleetJobConfigEditDto, nullable: true, description: 'Config job edit summary (fleet S3 §4.3). Null for nax jobs and on list pages.' })
  declare configEdit: FleetJobConfigEditDto | null;
  @ApiPropertyOptional({ type: JobRuleOverrideSummaryDto, nullable: true, description: 'The summary of the repo rule override this job was assigned (US-008). Null when the job was assigned without one.' })
  declare ruleOverride: JobRuleOverrideSummaryDto | null;

  /**
   * Internal columns (runnerBootId, eventSeq, ackedRunnerSeq, attributedAt) stay server-side. `feature` leaves out a
   * thread's id, as `threadId` does: a read that knows the viewer may see the thread puts both back (#760).
   */
  static from(r: FleetJobRecord, pendingApprovals = 0): FleetJobDto {
    return Object.assign(new FleetJobDto(), {
      reviewDecisions: r.reviewDecisions ?? null,
      id: r.id, projectId: r.projectId, repoId: r.repoId, ref: r.ref, command: r.command, feature: jobFeatureFor(r, false),
      planFrom: r.planFrom, profiles: r.profiles, maxCostUsd: r.maxCostUsd, bashMode: r.bashMode,
      approvalTimeoutSec: r.approvalTimeoutSec, pendingApprovals,
      selectorLabels: r.selectorLabels, pinnedRunnerId: r.pinnedRunnerId, runnerId: r.runnerId, leaseEpoch: r.leaseEpoch,
      state: r.state, stateReason: r.stateReason, requestedById: r.requestedById, requesterName: null, threadId: null, threadTitle: null, queuedAt: r.queuedAt.toISOString(),
      assignedAt: iso(r.assignedAt), startedAt: iso(r.startedAt), finishedAt: iso(r.finishedAt),
      cancelRequestedAt: iso(r.cancelRequestedAt), attentionDismissedAt: iso(r.attentionDismissedAt ?? null), attentionDismissedByName: null,
      naxRunId: r.naxRunId, naxLogRunId: r.naxLogRunId,
      naxCostRunId: r.naxCostRunId, progress: r.progress ?? null, currentStoryId: r.currentStoryId,
      currentPhase: r.currentPhase, costSpentUsd: r.costSpentUsd, lastHeartbeatAt: iso(r.lastHeartbeatAt),
      finishResult: r.finishResult, escalationReason: r.escalationReason, exitCode: r.exitCode,
      resultBranch: r.resultBranch, resultSha: r.resultSha, resultPrUrl: r.resultPrUrl, wipPush: r.wipPush,
      fixOutcome: r.fixOutcome ?? null, fixReady: r.fixReady ?? null,
      // US-003: the AGENT input and result, as the shape guards mapped them (absent becomes null).
      agent: r.agentInput ?? null, agentResult: r.agentResult ?? null,
      stories: r.stories, storiesTruncated: r.storiesTruncated, postRun: r.postRun, workflow: r.workflow ?? null,
      scheduleId: r.scheduleId, coalescedCount: r.coalescedCount, tickets: null, configEdit: null,
      // US-008: the summary of the rule override the job was assigned, as the record carries it.
      ruleOverride: r.ruleOverride ? Object.assign(new JobRuleOverrideSummaryDto(), r.ruleOverride) : null,
    });
  }

  /** D149, D433: a list page leaves the story list and post-run stages out; `GET :id` carries them. */
  static summary(r: FleetJobRecord, pendingApprovals = 0): FleetJobDto {
    return Object.assign(FleetJobDto.from(r, pendingApprovals), { ticketCount: r.ticketCount, reviewDecisions: null, stories: null, storiesTruncated: false, postRun: null, workflow: null });
  }
}

export class PlacementMisfitDto {
  @ApiProperty() declare runnerId: string;
  @ApiProperty() declare name: string;
  @ApiProperty({ enum: ['disabled', 'offline', 'budget_paused', 'labels', 'executor', 'protocol', 'provider_missing', 'provider_unavailable', 'sandbox', 'interaction', 'tools', 'approvals_relay', 'busy_repo', 'capacity', 'config_jobs', 'trust_domain', 'thread_capacity', 'thread_backend', 'thread_modes', 'thread_worktrees', 'threads_disabled', 'thread_images', 'thread_write', 'project_threads', 'workspace_threads', 'bot_review', 'bot_fix', 'bot_rulings', 'agents_run', 'builtin_explore', 'job_variables', 'missions'] })
  declare reason: MisfitReason;
}

export class PlacementSummaryDto {
  @ApiProperty() declare assigned: boolean;
  @ApiPropertyOptional({ type: String, nullable: true }) declare runnerId: string | null;
  @ApiProperty({ type: [PlacementMisfitDto] }) declare misfits: PlacementMisfitDto[];
}

export class DispatchResultDto {
  @ApiProperty({ type: FleetJobDto }) declare job: FleetJobDto;
  @ApiProperty({ type: PlacementSummaryDto }) declare placement: PlacementSummaryDto;
}

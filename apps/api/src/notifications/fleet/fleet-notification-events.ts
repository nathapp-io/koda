import { FleetJobState } from '../../common/enums';
import type { BudgetScopeType } from '../../fleet/budgets/domain/budget.domain';
import { CI_TARGET_KINDS, type CiTargetKind } from '../../fleet/ci-sync/ci-target.domain';
import type { FlowQuestion } from '../../fleet/flows/flow-calls';
import { OPERATOR_ACTION_KINDS, type OperatorActionKind } from '../../fleet/operator/domain/operator-action.domain';
import { SECRET_SCOPES, type SecretScope } from '../../fleet/secrets/secret.domain';

/**
 * Fleet S4a §2.4: outbox event types the fleet enqueues for notifications, their payloads and the pure helpers
 * shared by the enqueue side (fleet modules) and the consumers (notifications/fleet). No Nest imports here, so
 * fleet modules can import it without a module cycle.
 */
export const FLEET_JOB_OUTCOME = 'fleet_job_outcome';
export const FLEET_BUDGET_INCIDENT = 'fleet_budget_incident';
export const FLEET_HEALTH_ALERT = 'fleet_health_alert';
export const FLEET_FLOW_STOPPED = 'fleet_flow_stopped';
export const FLEET_FLOW_QUESTIONS = 'fleet_flow_questions';
export const FLEET_CI_TARGET_ADDED = 'fleet_ci_target_added';
export const FLEET_MISSION_NOTICE = 'fleet_mission_notice';
export const FLEET_OPERATOR_ACTION = 'fleet_operator_action';

export type MissionNotice =
  | { kind: 'items'; count: number; text: string }
  | { kind: 'paused'; reason: string | null; detail: string | null }
  | { kind: 'stopped'; reason: string | null; detail: string | null }
  | { kind: 'completed' }
  | { kind: 'merged'; prNumber: number }
  | { kind: 'to_merge'; prNumber: number; reason: string | null }
  | { kind: 'budget'; spentUsd: string; costCapUsd: string };
export interface FleetMissionNoticePayload {
  noticeId: string; missionId: string; projectId: string; mission: string;
  approvalRequestId: string | null; creatorType: 'USER' | 'AGENT'; creatorId: string; notice: MissionNotice;
}

export const JOB_OUTCOMES = ['escalated', 'failed', 'crashed', 'pr_opened'] as const;
export type JobOutcome = (typeof JOB_OUTCOMES)[number];
export const HEALTH_ALERT_KINDS = ['runner_offline', 'credential_expiring', 'heartbeat_missed'] as const;
export type HealthAlertKind = (typeof HEALTH_ALERT_KINDS)[number];
const BUDGET_INCIDENT_KINDS = ['warn', 'hard_stop'] as const;
export type BudgetIncidentNotifyKind = (typeof BUDGET_INCIDENT_KINDS)[number];

export interface FleetJobOutcomePayload { jobId: string; leaseEpoch: number; projectId: string; requestedById: string;
  outcome: JobOutcome; repo: string; feature: string; resultPrUrl: string | null }
export interface FleetBudgetIncidentPayload { incidentId: string; kind: BudgetIncidentNotifyKind; scope: string; spentUsd: string; amountUsd: string }
/** US-005: what a missed heartbeat says about it — its name, and the state that opened the alert. */
export const HEARTBEAT_ALERT_STATES = ['late', 'failed'] as const;
export type HeartbeatAlertState = (typeof HEARTBEAT_ALERT_STATES)[number];
export interface HeartbeatAlertSubject { name: string; state: HeartbeatAlertState }
/**
 * `runner` names the runner for `runner_offline` and `credential_expiring` and is the empty string for
 * `heartbeat_missed`, which carries `heartbeat` instead.
 */
export interface FleetHealthAlertPayload {
  alertId: string; kind: HealthAlertKind; runner: string; provider: string | null; expiresAt: string | null;
  heartbeat: HeartbeatAlertSubject | null;
}
export interface FleetFlowStoppedPayload {
  flowId: string; projectId: string; feature: string; stopReason: string; detail: string;
  approverId: string | null; creatorType: 'USER' | 'AGENT'; creatorId: string;
  /** Which stop of the flow this is, and when (ISO). An event stored before a flow could stop twice has neither. */
  stopId?: string; stoppedAt?: string;
}
export interface FleetFlowQuestionsPayload {
  flowId: string; projectId: string; feature: string;
  step: 'SPEC_REVIEW' | 'PRD_REVIEW' | 'RULE' | 'FIX'; jobId: string; questions: FlowQuestion[];
  approverId: string | null; creatorType: 'USER' | 'AGENT'; creatorId: string;
}

/** A secret is now copied to one more place. Names only: nothing of the value or of a token. */
export interface FleetCiTargetAddedPayload {
  targetId: string;
  /** Tells two adds of one row apart: a row whose removal is pending is taken over. */
  revision: number;
  secretName: string;
  scope: SecretScope;
  kind: CiTargetKind;
  /** `owner/name`. */
  repo: string;
  environment: string;
  /** The project of the repo. */
  projectId: string;
  actorType: 'USER' | 'AGENT';
  actorId: string;
}
const FAILURE_OUTCOME: Readonly<Record<string, JobOutcome>> = Object.freeze({
  [FleetJobState.ESCALATED]: 'escalated',
  [FleetJobState.FAILED]: 'failed',
  [FleetJobState.CRASHED]: 'crashed',
});

/** S4a §2.4: which terminal states notify the requester. CANCELLED and a COMPLETED job without a PR do not. */
export function jobOutcomeOf(state: string, resultPrUrl: string | null): JobOutcome | null {
  if (Object.prototype.hasOwnProperty.call(FAILURE_OUTCOME, state)) return FAILURE_OUTCOME[state];
  return state === FleetJobState.COMPLETED && resultPrUrl ? 'pr_opened' : null;
}

export function buildJobOutcomePayload(
  job: { id: string; leaseEpoch: number; projectId: string; requestedById: string; feature: string; resultPrUrl: string | null },
  repo: string,
  outcome: JobOutcome,
): FleetJobOutcomePayload {
  return {
    jobId: job.id, leaseEpoch: job.leaseEpoch, projectId: job.projectId, requestedById: job.requestedById,
    outcome, repo, feature: job.feature, resultPrUrl: job.resultPrUrl ?? null,
  };
}

/** The BudgetIncident_threshold_key columns: stable across re-evaluations, so it is the notification source id. */
export function budgetIncidentId(policyId: string, kind: BudgetIncidentNotifyKind, windowStart: Date, amountUsd: string): string {
  return `${policyId}:${kind}:${windowStart.toISOString()}:${amountUsd}`;
}

/** `name` is the project key, `owner/name` of the repo, or the runner name; null when the row is gone. */
export function budgetScopeLabel(scopeType: BudgetScopeType, scopeId: string | null, name: string | null): string {
  if (scopeType === 'global') return 'global';
  if (name === null) return `${scopeType} ${scopeId ?? ''}`.trim();
  return scopeType === 'repo' ? name : `${scopeType} ${name}`;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const textOrNull = (v: unknown): string | null => (isText(v) ? v : null);
const oneOf = <T extends string>(values: readonly T[], v: unknown): v is T => typeof v === 'string' && (values as readonly string[]).includes(v);

export function parseJobOutcomePayload(raw: unknown): FleetJobOutcomePayload | null {
  if (!isObject(raw)) return null;
  const { jobId, leaseEpoch, projectId, requestedById, outcome, repo, feature, resultPrUrl } = raw;
  if (!isText(jobId) || !isText(projectId) || !isText(requestedById) || !isText(repo) || typeof feature !== 'string') return null;
  if (typeof leaseEpoch !== 'number' || !Number.isInteger(leaseEpoch) || !oneOf(JOB_OUTCOMES, outcome)) return null;
  return { jobId, leaseEpoch, projectId, requestedById, outcome, repo, feature, resultPrUrl: textOrNull(resultPrUrl) };
}

export function parseBudgetIncidentPayload(raw: unknown): FleetBudgetIncidentPayload | null {
  if (!isObject(raw)) return null;
  const { incidentId, kind, scope, spentUsd, amountUsd } = raw;
  if (!isText(incidentId) || !oneOf(BUDGET_INCIDENT_KINDS, kind) || !isText(scope) || !isText(spentUsd) || !isText(amountUsd)) return null;
  return { incidentId, kind, scope, spentUsd, amountUsd };
}

export function parseFlowStoppedPayload(raw: unknown): FleetFlowStoppedPayload | null {
  if (!isObject(raw)) return null;
  const { flowId, projectId, feature, stopReason, detail, approverId, creatorType, creatorId } = raw;
  if (!isText(flowId) || !isText(projectId) || typeof feature !== 'string' || !isText(stopReason)
    || typeof detail !== 'string' || (approverId !== null && !isText(approverId))
    || (creatorType !== 'USER' && creatorType !== 'AGENT') || !isText(creatorId)) return null;
  const validApproverId: string | null = typeof approverId === 'string' ? approverId : null;
  return {
    flowId, projectId, feature, stopReason, detail, approverId: validApproverId, creatorType, creatorId,
    ...(isText(raw.stopId) ? { stopId: raw.stopId } : {}), ...(isText(raw.stoppedAt) ? { stoppedAt: raw.stoppedAt } : {}),
  };
}

export function parseFlowQuestionsPayload(raw: unknown): FleetFlowQuestionsPayload | null {
  if (!isObject(raw)) return null;
  const { flowId, projectId, feature, step, jobId, questions, approverId, creatorType, creatorId } = raw;
  if (!isText(flowId) || !isText(projectId) || typeof feature !== 'string'
    || (step !== 'SPEC_REVIEW' && step !== 'PRD_REVIEW' && step !== 'RULE' && step !== 'FIX') || !isText(jobId)
    || !Array.isArray(questions) || questions.length === 0
    || (approverId !== null && !isText(approverId))
    || (creatorType !== 'USER' && creatorType !== 'AGENT') || !isText(creatorId)) return null;
  const parsedQuestions: FlowQuestion[] = [];
  for (const question of questions) {
    if (!isObject(question) || typeof question.id !== 'string' || typeof question.question !== 'string') return null;
    parsedQuestions.push({ id: question.id, question: question.question });
  }
  return {
    flowId, projectId, feature, step, jobId, questions: parsedQuestions,
    approverId: typeof approverId === 'string' ? approverId : null, creatorType, creatorId,
  };
}

const parseHeartbeatAlert = (raw: unknown): HeartbeatAlertSubject | null => {
  if (!isObject(raw) || !isText(raw.name) || !oneOf(HEARTBEAT_ALERT_STATES, raw.state)) return null;
  return { name: raw.name, state: raw.state };
};

/** US-005: a `runner` only for the two kinds about a runner, a `heartbeat` only for the one about a heartbeat. */
export function parseHealthAlertPayload(raw: unknown): FleetHealthAlertPayload | null {
  if (!isObject(raw)) return null;
  const { alertId, kind, runner, provider, expiresAt, heartbeat } = raw;
  if (!isText(alertId) || !oneOf(HEALTH_ALERT_KINDS, kind)) return null;
  if (kind === 'heartbeat_missed') {
    const subject = parseHeartbeatAlert(heartbeat);
    if (subject === null) return null;
    return { alertId, kind, runner: '', provider: textOrNull(provider), expiresAt: textOrNull(expiresAt), heartbeat: subject };
  }
  if (!isText(runner)) return null;
  return { alertId, kind, runner, provider: textOrNull(provider), expiresAt: textOrNull(expiresAt), heartbeat: null };
}

export function parseMissionNoticePayload(raw: unknown): FleetMissionNoticePayload | null {
  if (!isObject(raw) || !isObject(raw.notice)) return null;
  const { noticeId, missionId, projectId, mission, approvalRequestId, creatorType, creatorId, notice } = raw;
  if (!isText(noticeId) || !isText(missionId) || !isText(projectId) || typeof mission !== 'string'
    || (approvalRequestId !== null && !isText(approvalRequestId))
    || (creatorType !== 'USER' && creatorType !== 'AGENT') || !isText(creatorId)) return null;
  let valid: MissionNotice;
  switch (notice.kind) {
    case 'items':
      if (typeof notice.count !== 'number' || !Number.isInteger(notice.count) || typeof notice.text !== 'string') return null;
      valid = { kind: 'items', count: notice.count, text: notice.text }; break;
    case 'paused': case 'stopped':
      if (!Object.prototype.hasOwnProperty.call(notice, 'reason') || !Object.prototype.hasOwnProperty.call(notice, 'detail')
        || (notice.reason !== null && typeof notice.reason !== 'string') || (notice.detail !== null && typeof notice.detail !== 'string')) return null;
      valid = { kind: notice.kind, reason: typeof notice.reason === 'string' ? notice.reason : null, detail: typeof notice.detail === 'string' ? notice.detail : null }; break;
    case 'completed': valid = { kind: 'completed' }; break;
    case 'merged':
      if (typeof notice.prNumber !== 'number' || !Number.isInteger(notice.prNumber)) return null;
      valid = { kind: 'merged', prNumber: notice.prNumber }; break;
    case 'to_merge':
      if (typeof notice.prNumber !== 'number' || !Number.isInteger(notice.prNumber) || !Object.prototype.hasOwnProperty.call(notice, 'reason')
        || (notice.reason !== null && typeof notice.reason !== 'string')) return null;
      valid = { kind: 'to_merge', prNumber: notice.prNumber, reason: typeof notice.reason === 'string' ? notice.reason : null }; break;
    case 'budget':
      if (typeof notice.spentUsd !== 'string' || typeof notice.costCapUsd !== 'string') return null;
      valid = { kind: 'budget', spentUsd: notice.spentUsd, costCapUsd: notice.costCapUsd }; break;
    default: return null;
  }
  return { noticeId, missionId, projectId, mission, approvalRequestId: typeof approvalRequestId === 'string' ? approvalRequestId : null, creatorType, creatorId, notice: valid };
}

export function parseCiTargetAddedPayload(raw: unknown): FleetCiTargetAddedPayload | null {
  if (!isObject(raw)) return null;
  const { targetId, revision, secretName, scope, kind, repo, environment, projectId, actorType, actorId } = raw;
  if (!isText(targetId) || typeof revision !== 'number' || !Number.isInteger(revision) || !isText(secretName)
    || !oneOf(SECRET_SCOPES, scope) || !oneOf(CI_TARGET_KINDS, kind) || !isText(repo) || typeof environment !== 'string'
    || !isText(projectId) || (actorType !== 'USER' && actorType !== 'AGENT') || !isText(actorId)) return null;
  return { targetId, revision, secretName, scope, kind, repo, environment, projectId, actorType, actorId };
}

/**
 * US-010: the outcomes of an operator action that a person hears about. `ended` and `restarted` tell
 * nobody, so they are none of the event's business.
 */
export const OPERATOR_ACTION_EVENT_OUTCOMES = ['stopped', 'not_stopped', 'not_restarted', 'failed_again', 'not_rerun', 'not_cleaned'] as const;
export type OperatorActionEventOutcome = (typeof OPERATOR_ACTION_EVENT_OUTCOMES)[number];

/**
 * The outcomes each kind of action can settle with for a person to hear about: a stop only stops or fails to
 * stop, and a restart only ever reaches a person as its failure. A CI rerun tells nobody yet (US-008);
 * `failed_again` and `not_rerun` are its events from US-010 on. operator-leftovers US-013: a stop of leftover
 * processes tells nobody either, and none of its outcomes names a person until US-015. Anything else is no
 * event of this type.
 */
const OPERATOR_ACTION_EVENT_OUTCOMES_OF: Record<OperatorActionKind, readonly OperatorActionEventOutcome[]> = {
  stop_job: ['stopped', 'not_stopped'],
  restart_runner: ['not_restarted'],
  rerun_ci: ['failed_again', 'not_rerun'],
  stop_leftovers: ['not_cleaned'],
};

/**
 * US-010: the settled operator action. A job's stop carries its project, repo and requester; a runner's
 * restart has no project at all, so those four are null.
 */
export interface FleetOperatorActionPayload {
  actionId: string;
  kind: OperatorActionKind;
  outcome: OperatorActionEventOutcome;
  subjectId: string;
  subjectName: string;
  projectId: string | null;
  /** `<owner>/<name>` of the job's repo; null for a restart. */
  repo: string | null;
  requestedById: string | null;
  requestedByType: 'USER' | 'AGENT' | null;
  /** Runner name for a failed leftover stop; null for other action kinds and older event payloads. */
  runner: string | null;
}

/**
 * US-010: the payload of a `fleet_operator_action`. A job's stop names its project: its notification
 * links to the job's page, and a payload without one is malformed rather than a notice about nowhere.
 */
export function parseOperatorActionPayload(raw: unknown): FleetOperatorActionPayload | null {
  if (!isObject(raw)) return null;
  const { actionId, kind, outcome, subjectId, subjectName, projectId, repo, requestedById, requestedByType } = raw;
  if (!isText(actionId) || !oneOf(OPERATOR_ACTION_KINDS, kind) || !oneOf(OPERATOR_ACTION_EVENT_OUTCOMES, outcome)) return null;
  // A kind and an outcome that cannot settle together are malformed, not a notice about something else.
  if (!oneOf(OPERATOR_ACTION_EVENT_OUTCOMES_OF[kind], outcome)) return null;
  if (!isText(subjectId) || !isText(subjectName)) return null;
  if (kind === 'stop_leftovers') {
    if (!isText(raw.runner) || requestedById !== null || requestedByType !== null || !isText(projectId) || !isText(repo)) return null;
    return { actionId, kind, outcome, subjectId, subjectName, projectId, repo, requestedById: null, requestedByType: null, runner: raw.runner };
  }
  if (raw.runner !== undefined && raw.runner !== null) return null;
  if (kind === 'restart_runner') {
    return {
      actionId, kind, outcome, subjectId, subjectName,
      projectId: null, repo: null, requestedById: null, requestedByType: null, runner: null,
    };
  }
  if (!isText(projectId) || !isText(repo)) return null;
  if (kind === 'rerun_ci') {
    if (requestedById !== null || requestedByType !== null) return null;
    return { actionId, kind, outcome, subjectId, subjectName, projectId, repo, requestedById: null, requestedByType: null, runner: null };
  }
  if (!isText(requestedById) || (requestedByType !== 'USER' && requestedByType !== 'AGENT')) return null;
  return { actionId, kind, outcome, subjectId, subjectName, projectId, repo, requestedById, requestedByType, runner: null };
}

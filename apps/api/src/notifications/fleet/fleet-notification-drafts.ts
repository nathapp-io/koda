import { BODY_MAX, NotificationDraft, TITLE_MAX, truncate } from '../notification.types';
import type {
  FleetBudgetIncidentPayload, FleetCiTargetAddedPayload, FleetFlowQuestionsPayload, FleetFlowStoppedPayload, FleetHealthAlertPayload, FleetJobOutcomePayload, FleetMissionNoticePayload, FleetOperatorActionPayload,
} from './fleet-notification-events';

/** Fleet S4a contract "Kinds, links and params": pure builders, English fallback titles (D510: no command text). */

const usd = (v: string): string => {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(2) : v;
};

const fleetDraft = (d: Omit<NotificationDraft, 'title' | 'body' | 'actorId'> & { title: string }): NotificationDraft => ({
  ...d, title: truncate(d.title, TITLE_MAX), body: null, actorId: null,
});

export function jobOutcomeDraft(p: FleetJobOutcomePayload, slug: string): NotificationDraft {
  const pr = p.outcome === 'pr_opened';
  return fleetDraft({
    userId: p.requestedById, projectId: p.projectId, category: 'FLEET_NEEDS_YOU', kind: `job_${p.outcome}`,
    title: pr ? `Fleet job on ${p.repo} opened a PR` : `Fleet job on ${p.repo} ${p.outcome}`,
    link: `/${slug}/fleet/jobs/${p.jobId}`,
    params: pr ? { repo: p.repo, feature: p.feature, prUrl: p.resultPrUrl ?? '' } : { repo: p.repo, feature: p.feature, state: p.outcome },
    sourceType: 'fleet_job', sourceId: `${p.jobId}:${p.leaseEpoch}`,
  });
}

export function missionNoticeDraft(p: FleetMissionNoticePayload, slug: string, userId: string): NotificationDraft {
  const n = p.notice;
  let title: string;
  let body: string | null = null;
  let params: NotificationDraft['params'] = { missionId: p.missionId, mission: p.mission };
  switch (n.kind) {
    case 'items': title = `Mission ${p.mission} needs you: ${n.count} new item(s)`; body = n.text; params = { ...params, count: n.count }; break;
    case 'paused': case 'stopped': title = n.kind === 'paused' ? `Mission ${p.mission} is paused` : `Mission ${p.mission} stopped`; body = n.detail || n.reason || null; params = { ...params, reason: n.reason ?? '', detail: n.detail ?? '' }; break;
    case 'completed': title = `Mission ${p.mission} is complete`; break;
    case 'merged': title = `Mission ${p.mission}: koda merged pull request #${n.prNumber}`; params = { ...params, prNumber: n.prNumber }; break;
    case 'to_merge': title = `Mission ${p.mission}: pull request #${n.prNumber} waits for a person to merge it`; body = n.reason; params = { ...params, prNumber: n.prNumber, reason: n.reason ?? '' }; break;
    case 'budget': title = `Mission ${p.mission} has spent $${usd(n.spentUsd)} of $${usd(n.costCapUsd)}`; params = { ...params, spentUsd: usd(n.spentUsd), costCapUsd: usd(n.costCapUsd) }; break;
  }
  return { userId, projectId: p.projectId, category: 'FLEET_NEEDS_YOU', kind: `mission_${n.kind}`, title: truncate(title, TITLE_MAX), body: body === null ? null : truncate(body, BODY_MAX), link: `/${slug}/missions/${p.missionId}`, params, sourceType: 'fleet_mission', sourceId: p.noticeId, actorId: null };
}

export function flowStoppedDraft(p: FleetFlowStoppedPayload, slug: string, userId: string): NotificationDraft {
  return {
    userId, projectId: p.projectId, category: 'FLEET_NEEDS_YOU', kind: 'flow_stopped',
    title: truncate(`Flow stopped: ${p.feature}`, TITLE_MAX), body: truncate(p.detail, BODY_MAX),
    link: `/${slug}/flows/${p.flowId}`, params: { flowId: p.flowId, feature: p.feature, stopReason: p.stopReason },
    sourceType: 'fleet_flow', sourceId: p.stopId ?? p.flowId, actorId: null,
  };
}

export function flowQuestionsDraft(p: FleetFlowQuestionsPayload, slug: string, userId: string): NotificationDraft {
  const body = p.questions.map(({ id, question }) => `${id}. ${question}`).join(' ');
  return {
    userId, projectId: p.projectId, category: 'FLEET_NEEDS_YOU', kind: 'flow_questions',
    title: truncate(`Flow needs answers: ${p.feature}`, TITLE_MAX), body: truncate(body, BODY_MAX),
    link: `/${slug}/flows/${p.flowId}`,
    params: { flowId: p.flowId, feature: p.feature, step: p.step, count: p.questions.length },
    sourceType: 'fleet_flow', sourceId: `${p.flowId}:${p.jobId}`, actorId: null,
  };
}

export function budgetDrafts(adminIds: readonly string[], p: FleetBudgetIncidentPayload): NotificationDraft[] {
  const spentUsd = usd(p.spentUsd);
  const amountUsd = usd(p.amountUsd);
  return adminIds.map((userId) => fleetDraft({
    userId, projectId: null, category: 'FLEET_HEALTH', kind: `budget_${p.kind}`,
    title: `Budget ${p.scope}: $${spentUsd} of $${amountUsd}`, link: '/admin/fleet/budgets',
    params: { scope: p.scope, spentUsd, amountUsd }, sourceType: 'fleet_budget_incident', sourceId: p.incidentId,
  }));
}

/** US-005: a missed heartbeat tells every admin, in the two kinds its state names, on the operator page. */
function heartbeatHealthDraft(userId: string, p: FleetHealthAlertPayload): NotificationDraft {
  // `parseHealthAlertPayload` requires `heartbeat` for this kind, so the fallback only guards a direct caller.
  const { name, state } = p.heartbeat ?? { name: '', state: 'failed' as const };
  const late = state === 'late';
  return fleetDraft({
    userId, projectId: null, category: 'FLEET_HEALTH', kind: late ? 'heartbeat_late' : 'heartbeat_failed',
    title: late ? `Heartbeat ${name} is late` : `Heartbeat ${name} reported a failure`,
    link: '/admin/operator', params: { name }, sourceType: 'fleet_health_alert', sourceId: p.alertId,
  });
}

export function healthDrafts(adminIds: readonly string[], p: FleetHealthAlertPayload): NotificationDraft[] {
  if (p.kind === 'heartbeat_missed') return adminIds.map((userId) => heartbeatHealthDraft(userId, p));
  const offline = p.kind === 'runner_offline';
  const provider = p.provider ?? '';
  const expiresAt = (p.expiresAt ?? '').slice(0, 10);
  return adminIds.map((userId) => fleetDraft({
    userId, projectId: null, category: 'FLEET_HEALTH', kind: p.kind,
    title: offline ? `Runner ${p.runner} is offline` : `${provider} credential on ${p.runner} expires ${expiresAt}`,
    link: offline ? '/admin/fleet/runners' : '/admin/fleet/credentials',
    params: offline ? { runner: p.runner } : { runner: p.runner, provider, expiresAt },
    sourceType: 'fleet_health_alert', sourceId: p.alertId,
  }));
}

/** A security notice: every admin, the one who added the target included. `slug` is read for a project secret. */
export function ciTargetAddedDrafts(
  adminIds: readonly string[], p: FleetCiTargetAddedPayload, slug: string | null,
): NotificationDraft[] {
  return adminIds.map((userId) => fleetDraft({
    userId, projectId: null, category: 'FLEET_HEALTH', kind: 'ci_target_added',
    title: `CI secret ${p.secretName} is now copied to ${p.repo}`,
    link: p.scope === 'GLOBAL' ? '/admin/fleet/secrets' : `/${slug}/settings?tab=secrets`,
    params: { name: p.secretName, repo: p.repo, kind: p.kind, environment: p.environment, scope: p.scope },
    sourceType: 'fleet_ci_target', sourceId: `${p.targetId}:${p.revision}`,
  }));
}

/** US-010: a job whose stop an operator settled: stopped or not, the person or admins are sent to the job. */
export function operatorJobActionDraft(
  p: FleetOperatorActionPayload, slug: string, userId: string,
): NotificationDraft {
  if (p.kind === 'stop_leftovers') {
    const runner = p.runner ?? '';
    return fleetDraft({
      userId, projectId: p.projectId, category: 'FLEET_HEALTH', kind: 'operator_leftovers_not_cleaned',
      title: `Operator could not stop leftover processes on ${runner}`,
      link: `/${slug}/fleet/jobs/${p.subjectId}`,
      params: { runner, feature: p.subjectName },
      sourceType: 'operator_action', sourceId: p.actionId,
    });
  }
  const stopped = p.outcome === 'stopped';
  return fleetDraft({
    userId, projectId: p.projectId,
    category: stopped ? 'FLEET_NEEDS_YOU' : 'FLEET_HEALTH',
    kind: stopped ? 'operator_job_stopped' : 'operator_job_not_stopped',
    title: stopped ? `Operator stopped a silent job on ${p.repo}` : `Operator could not stop a job on ${p.repo}`,
    link: `/${slug}/fleet/jobs/${p.subjectId}`,
    params: { repo: p.repo ?? '', feature: p.subjectName },
    sourceType: 'operator_action', sourceId: p.actionId,
  });
}

/** US-010: a runner restart the operator could not confirm: every admin, on the operator page. */
export function operatorCiRerunDraft(p: FleetOperatorActionPayload, userId: string): NotificationDraft {
  const failedAgain = p.outcome === 'failed_again';
  return fleetDraft({
    userId, projectId: p.projectId, category: 'FLEET_HEALTH',
    kind: failedAgain ? 'operator_ci_failed_again' : 'operator_ci_not_rerun',
    title: failedAgain ? `CI failed again after a rerun on ${p.repo}` : `Operator could not rerun CI on ${p.repo}`,
    link: '/admin/operator', params: { repo: p.repo ?? '', run: p.subjectName },
    sourceType: 'operator_action', sourceId: p.actionId,
  });
}

/** US-010: a runner restart the operator could not confirm: every admin, on the operator page. */
export function operatorRunnerNotRestartedDraft(p: FleetOperatorActionPayload, userId: string): NotificationDraft {
  return fleetDraft({
    userId, projectId: null, category: 'FLEET_HEALTH', kind: 'operator_runner_not_restarted',
    title: `Operator could not restart runner ${p.subjectName}`, link: '/admin/operator',
    params: { runner: p.subjectName }, sourceType: 'operator_action', sourceId: p.actionId,
  });
}

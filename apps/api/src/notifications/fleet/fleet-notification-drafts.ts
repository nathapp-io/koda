import { BODY_MAX, NotificationDraft, TITLE_MAX, truncate } from '../notification.types';
import type {
  FleetBudgetIncidentPayload, FleetCiTargetAddedPayload, FleetFlowQuestionsPayload, FleetFlowStoppedPayload, FleetHealthAlertPayload, FleetJobOutcomePayload,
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

export function healthDrafts(adminIds: readonly string[], p: FleetHealthAlertPayload): NotificationDraft[] {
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

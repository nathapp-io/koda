import { ciTargetAddedDrafts, operatorCiRerunDraft, operatorJobActionDraft } from './fleet-notification-drafts';
import { budgetDrafts, flowStoppedDraft, healthDrafts, jobOutcomeDraft } from './fleet-notification-drafts';
import type { FleetOperatorActionPayload } from './fleet-notification-events';

describe('fleet notification drafts', () => {
  const outcome = { jobId: 'j1', leaseEpoch: 2, projectId: 'p1', requestedById: 'u1', outcome: 'escalated' as const, repo: 'acme/app', feature: 'add', resultPrUrl: null };
  it('drafts job escalation', () => expect(jobOutcomeDraft(outcome, 'web')).toMatchObject({ userId: 'u1', kind: 'job_escalated', link: '/web/fleet/jobs/j1' }));
  it('keys flow stops by stop id', () => {
    const stop = { flowId: 'f1', projectId: 'p1', feature: 'add', stopReason: 'step_failed', detail: 'x', approverId: null, creatorType: 'USER' as const, creatorId: 'u1' };
    expect(flowStoppedDraft({ ...stop, stopId: 'f1:stop' }, 'web', 'u1').sourceId).toBe('f1:stop');
    expect(flowStoppedDraft(stop, 'web', 'u1').sourceId).toBe('f1');
  });
  it('drafts PR opened', () => expect(jobOutcomeDraft({ ...outcome, outcome: 'pr_opened', resultPrUrl: 'https://github.com/acme/app/pull/7' }, 'web')).toMatchObject({ kind: 'job_pr_opened' }));
  it('truncates long job titles', () => expect(jobOutcomeDraft({ ...outcome, repo: `acme/${'x'.repeat(400)}` }, 'web').title.length).toBeLessThanOrEqual(200));
  it('drafts budget incidents', () => expect(budgetDrafts(['a1'], { incidentId: 'i1', kind: 'hard_stop', scope: 'global', spentUsd: '12.3', amountUsd: '10' })[0]).toMatchObject({ kind: 'budget_hard_stop', category: 'FLEET_HEALTH' }));
  it('drafts health alerts', () => expect(healthDrafts(['a1'], { alertId: 'al1', kind: 'runner_offline', runner: 'box', provider: null, expiresAt: null, heartbeat: null })[0]).toMatchObject({ kind: 'runner_offline' }));
  it('drafts missed heartbeat notices for every admin', () => expect(healthDrafts(['a1', 'a2'], { alertId: 'h1', kind: 'heartbeat_missed', runner: '', provider: null, expiresAt: null, heartbeat: { name: 'cron', state: 'late' } })).toHaveLength(2));
  it('drafts heartbeat failure', () => expect(healthDrafts(['a1'], { alertId: 'h2', kind: 'heartbeat_missed', runner: '', provider: null, expiresAt: null, heartbeat: { name: 'cron', state: 'failed' } })[0]).toMatchObject({ kind: 'heartbeat_failed' }));
  it('returns no budget drafts without admins', () => expect(budgetDrafts([], { incidentId: 'i', kind: 'warn', scope: 'global', spentUsd: '1', amountUsd: '2' })).toEqual([]));
});

describe('ciTargetAddedDrafts', () => {
  const payload = { targetId: 't1', revision: 2, secretName: 'DEPLOY_VALUE', scope: 'REPO' as const, kind: 'GITLAB_PROJECT' as const, repo: 'group/lab', environment: '*', projectId: 'p1', actorType: 'USER' as const, actorId: 'a1' };
  it('links project secrets to project settings', () => expect(ciTargetAddedDrafts(['a1'], payload, 'web')[0].link).toBe('/web/settings?tab=secrets'));
  it('links global secrets to admin settings', () => expect(ciTargetAddedDrafts(['a1'], { ...payload, scope: 'GLOBAL' }, null)[0].link).toBe('/admin/fleet/secrets'));
});

describe('operatorJobActionDraft leftovers', () => {
  it('AC-1: drafts the failure notice with runner, feature and job link', () => {
    const payload: FleetOperatorActionPayload = {
      actionId: 'act-left', kind: 'stop_leftovers', outcome: 'not_cleaned', subjectId: 'job-1', subjectName: 'feature-x',
      projectId: 'project-1', repo: 'acme/app', requestedById: null, requestedByType: null, runner: 'runner-blue',
    };
    expect(operatorJobActionDraft(payload, 'demo', 'admin-1')).toEqual(expect.objectContaining({
      userId: 'admin-1', projectId: 'project-1', category: 'FLEET_HEALTH', kind: 'operator_leftovers_not_cleaned',
      title: 'Operator could not stop leftover processes on runner-blue', link: '/demo/fleet/jobs/job-1',
      params: { runner: 'runner-blue', feature: 'feature-x' }, sourceType: 'operator_action', sourceId: 'act-left',
    }));
  });
});

describe('operatorCiRerunDraft', () => {
  const payload: FleetOperatorActionPayload = { actionId: 'act-ci', kind: 'rerun_ci', outcome: 'failed_again', subjectId: 'ci-1', subjectName: 'CI on #12', projectId: 'p1', repo: 'acme/web', requestedById: null, requestedByType: null, runner: null };
  it('AC-5: drafts failed-again title, repo and run params', () => expect(operatorCiRerunDraft(payload, 'admin-1')).toMatchObject({ kind: 'operator_ci_failed_again', title: 'CI failed again after a rerun on acme/web', link: '/admin/operator', params: { repo: 'acme/web', run: 'CI on #12' } }));
  it('AC-6: drafts not-rerun title', () => expect(operatorCiRerunDraft({ ...payload, outcome: 'not_rerun' }, 'admin-1')).toMatchObject({ kind: 'operator_ci_not_rerun', title: 'Operator could not rerun CI on acme/web', params: { repo: 'acme/web', run: 'CI on #12' } }));
});

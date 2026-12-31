import { ciTargetAddedDrafts } from './fleet-notification-drafts';
import { budgetDrafts, flowStoppedDraft, healthDrafts, jobOutcomeDraft } from './fleet-notification-drafts';

describe('fleet notification drafts (S4a contract: kinds, links, params)', () => {
  const outcome = { jobId: 'j1', leaseEpoch: 2, projectId: 'p1', requestedById: 'u1', outcome: 'escalated' as const, repo: 'acme/app', feature: 'add', resultPrUrl: null };

  it('job escalation -> requester, FLEET_NEEDS_YOU, job page, keyed per attempt', () => {
    expect(jobOutcomeDraft(outcome, 'web')).toEqual({
      userId: 'u1', projectId: 'p1', category: 'FLEET_NEEDS_YOU', kind: 'job_escalated',
      title: 'Fleet job on acme/app escalated', body: null, link: '/web/fleet/jobs/j1',
      params: { repo: 'acme/app', feature: 'add', state: 'escalated' }, sourceType: 'fleet_job', sourceId: 'j1:2', actorId: null,
    });
  });

  it('flow stop -> keyed per stop, and per flow for an event from before stops had an id', () => {
    const stop = { flowId: 'f1', projectId: 'p1', feature: 'add', stopReason: 'step_failed', detail: 'x', approverId: null, creatorType: 'USER' as const, creatorId: 'u1' };
    expect(flowStoppedDraft({ ...stop, stopId: 'f1:stopped:j1:2' }, 'web', 'u1').sourceId).toBe('f1:stopped:j1:2');
    expect(flowStoppedDraft(stop, 'web', 'u1').sourceId).toBe('f1');
  });

  it('job with a PR -> job_pr_opened with the PR url', () => {
    const d = jobOutcomeDraft({ ...outcome, outcome: 'pr_opened', resultPrUrl: 'https://github.com/acme/app/pull/7' }, 'web');
    expect(d).toMatchObject({ kind: 'job_pr_opened', title: 'Fleet job on acme/app opened a PR', params: { repo: 'acme/app', feature: 'add', prUrl: 'https://github.com/acme/app/pull/7' } });
  });

  it('truncates a title built from a very long repo name', () => {
    const d = jobOutcomeDraft({ ...outcome, repo: `acme/${'x'.repeat(400)}` }, 'web');
    expect(d.title.length).toBeLessThanOrEqual(200);
    expect(d.title.endsWith('…')).toBe(true);
  });

  it('budget incidents -> FLEET_HEALTH for admins, money shown with 2 decimals', () => {
    const [d] = budgetDrafts(['a1'], { incidentId: 'i1', kind: 'hard_stop', scope: 'project KODA', spentUsd: '12.3456', amountUsd: '10' });
    expect(d).toEqual({
      userId: 'a1', projectId: null, category: 'FLEET_HEALTH', kind: 'budget_hard_stop', title: 'Budget project KODA: $12.35 of $10.00',
      body: null, link: '/admin/fleet/budgets', params: { scope: 'project KODA', spentUsd: '12.35', amountUsd: '10.00' },
      sourceType: 'fleet_budget_incident', sourceId: 'i1', actorId: null,
    });
    expect(budgetDrafts(['a1'], { incidentId: 'i2', kind: 'warn', scope: 'global', spentUsd: '5', amountUsd: '10' })[0].kind).toBe('budget_warn');
  });

  it('health alerts -> runner_offline and credential_expiring', () => {
    const [off] = healthDrafts(['a1'], { alertId: 'al1', kind: 'runner_offline', runner: 'wk-mac', provider: null, expiresAt: null, heartbeat: null });
    expect(off).toMatchObject({ kind: 'runner_offline', category: 'FLEET_HEALTH', title: 'Runner wk-mac is offline', link: '/admin/fleet/runners', params: { runner: 'wk-mac' }, sourceType: 'fleet_health_alert', sourceId: 'al1', projectId: null });
    const [cred] = healthDrafts(['a1'], { alertId: 'al2', kind: 'credential_expiring', runner: 'wk-mac', provider: 'openai-codex', expiresAt: '2026-10-11T08:00:00.000Z', heartbeat: null });
    expect(cred).toMatchObject({
      kind: 'credential_expiring', title: 'openai-codex credential on wk-mac expires 2026-10-11', link: '/admin/fleet/credentials',
      params: { runner: 'wk-mac', provider: 'openai-codex', expiresAt: '2026-10-11' },
    });
  });

  it('AC-2: a late heartbeat -> heartbeat_late for every admin, on the operator page', () => {
    const drafts = healthDrafts(['a1', 'a2'], {
      alertId: 'h1', kind: 'heartbeat_missed', runner: '', provider: null, expiresAt: null,
      heartbeat: { name: 'nightly-backup', state: 'late' },
    });
    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toEqual({
      userId: 'a1', projectId: null, category: 'FLEET_HEALTH', kind: 'heartbeat_late',
      title: 'Heartbeat nightly-backup is late', body: null, link: '/admin/operator',
      params: { name: 'nightly-backup' }, sourceType: 'fleet_health_alert', sourceId: 'h1', actorId: null,
    });
    expect(drafts[1].userId).toBe('a2');
  });

  it('AC-3: a heartbeat whose last ping failed -> heartbeat_failed with its own title', () => {
    const [d] = healthDrafts(['a1'], {
      alertId: 'h2', kind: 'heartbeat_missed', runner: '', provider: null, expiresAt: null,
      heartbeat: { name: 'nightly-backup', state: 'failed' },
    });
    expect(d).toEqual({
      userId: 'a1', projectId: null, category: 'FLEET_HEALTH', kind: 'heartbeat_failed',
      title: 'Heartbeat nightly-backup reported a failure', body: null, link: '/admin/operator',
      params: { name: 'nightly-backup' }, sourceType: 'fleet_health_alert', sourceId: 'h2', actorId: null,
    });
  });

  it('no admins -> no drafts', () => {
    expect(budgetDrafts([], { incidentId: 'i', kind: 'warn', scope: 'global', spentUsd: '1', amountUsd: '2' })).toEqual([]);
  });
});

describe('ciTargetAddedDrafts', () => {
  const payload = {
    targetId: 't1', revision: 2, secretName: 'DEPLOY_VALUE', scope: 'REPO' as const, kind: 'GITLAB_PROJECT' as const,
    repo: 'group/lab', environment: '*', projectId: 'p1', actorType: 'USER' as const, actorId: 'a1',
  };

  it('tells each admin which secret is now copied where, with a link to the project settings', () => {
    expect(ciTargetAddedDrafts(['a1'], payload, 'web')).toEqual([{
      userId: 'a1', projectId: null, category: 'FLEET_HEALTH', kind: 'ci_target_added',
      title: 'CI secret DEPLOY_VALUE is now copied to group/lab', body: null, link: '/web/settings?tab=secrets',
      params: { name: 'DEPLOY_VALUE', repo: 'group/lab', kind: 'GITLAB_PROJECT', environment: '*', scope: 'REPO' },
      sourceType: 'fleet_ci_target', sourceId: 't1:2', actorId: null,
    }]);
  });

  it('links a global secret to the admin secrets page', () => {
    expect(ciTargetAddedDrafts(['a1'], { ...payload, scope: 'GLOBAL' }, null)[0].link).toBe('/admin/fleet/secrets');
  });
});

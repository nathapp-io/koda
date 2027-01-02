import { parseCiTargetAddedPayload } from './fleet-notification-events';
import {
  budgetIncidentId, budgetScopeLabel, buildJobOutcomePayload, jobOutcomeOf,
  parseBudgetIncidentPayload, parseFlowQuestionsPayload, parseFlowStoppedPayload, parseHealthAlertPayload, parseJobOutcomePayload,
  parseOperatorActionPayload,
} from './fleet-notification-events';

describe('jobOutcomeOf (S4a §2.4)', () => {
  it.each([
    ['ESCALATED', null, 'escalated'],
    ['FAILED', null, 'failed'],
    ['CRASHED', null, 'crashed'],
    ['COMPLETED', 'https://github.com/acme/app/pull/3', 'pr_opened'],
    ['COMPLETED', null, null],
    ['CANCELLED', null, null],
    ['RUNNING', null, null],
  ] as const)('%s with pr %s -> %s', (state, pr, expected) => {
    expect(jobOutcomeOf(state, pr)).toBe(expected);
  });
});

describe('buildJobOutcomePayload', () => {
  it('carries the attempt epoch, requester and the PR url', () => {
    const job = { id: 'j1', leaseEpoch: 3, projectId: 'p1', requestedById: 'u1', feature: 'add', resultPrUrl: 'https://x/pull/1' };
    expect(buildJobOutcomePayload(job, 'acme/app', 'pr_opened')).toEqual({
      jobId: 'j1', leaseEpoch: 3, projectId: 'p1', requestedById: 'u1', outcome: 'pr_opened', repo: 'acme/app', feature: 'add',
      resultPrUrl: 'https://x/pull/1',
    });
  });
});

describe('budgetIncidentId', () => {
  it('is the incident dedupe key (policy, kind, window, amount)', () => {
    expect(budgetIncidentId('pol1', 'warn', new Date('2026-10-01T00:00:00.000Z'), '10'))
      .toBe('pol1:warn:2026-10-01T00:00:00.000Z:10');
  });
});

describe('budgetScopeLabel', () => {
  it.each([
    ['global', null, null, 'global'],
    ['project', 'p1', 'KODA', 'project KODA'],
    ['repo', 'r1', 'acme/app', 'acme/app'],
    ['runner', 'rn1', 'wk-mac', 'runner wk-mac'],
    ['repo', 'r9', null, 'repo r9'],
  ] as const)('%s %s (%s) -> %s', (type, id, name, expected) => {
    expect(budgetScopeLabel(type, id, name)).toBe(expected);
  });
});

describe('payload parsers', () => {
  const outcome = { jobId: 'j1', leaseEpoch: 1, projectId: 'p1', requestedById: 'u1', outcome: 'failed', repo: 'acme/app', feature: 'f', resultPrUrl: null };

  it('accepts a well-formed job outcome and rejects bad ones', () => {
    expect(parseJobOutcomePayload(outcome)).toEqual(outcome);
    expect(parseJobOutcomePayload({ ...outcome, outcome: 'cancelled' })).toBeNull();
    expect(parseJobOutcomePayload({ ...outcome, leaseEpoch: '1' })).toBeNull();
    expect(parseJobOutcomePayload({ ...outcome, requestedById: '' })).toBeNull();
    expect(parseJobOutcomePayload(null)).toBeNull();
    expect(parseJobOutcomePayload('x')).toBeNull();
  });

  it('accepts a budget incident and rejects an unknown kind', () => {
    const p = { incidentId: 'i', kind: 'hard_stop', scope: 'global', spentUsd: '12.5', amountUsd: '10' };
    expect(parseBudgetIncidentPayload(p)).toEqual(p);
    expect(parseBudgetIncidentPayload({ ...p, kind: 'resumed' })).toBeNull();
  });

  it('accepts a complete flow-stopped payload unchanged and rejects missing/invalid fields', () => {
    const stopped = {
      flowId: 'flow-1', projectId: 'p1', feature: 'f', stopReason: 'step_failed', detail: 'failed',
      approverId: null, creatorType: 'USER', creatorId: 'u1',
    } as const;
    expect(parseFlowStoppedPayload(stopped)).toEqual(stopped);
    expect(parseFlowStoppedPayload({ ...stopped, flowId: undefined })).toBeNull();
    expect(parseFlowStoppedPayload({ ...stopped, creatorType: 'RUNNER' })).toBeNull();
    expect(parseFlowStoppedPayload({ ...stopped, approverId: null })).toEqual(stopped);
  });

  it('keeps the stop id and time of a flow-stopped payload, and drops ones of the wrong type', () => {
    const stopped = {
      flowId: 'flow-1', projectId: 'p1', feature: 'f', stopReason: 'step_failed', detail: 'failed',
      approverId: null, creatorType: 'USER', creatorId: 'u1',
    } as const;
    const named = { ...stopped, stopId: 'flow-1:stopped:j1:2', stoppedAt: '2026-12-25T05:24:01.000Z' };
    expect(parseFlowStoppedPayload(named)).toEqual(named);
    expect(parseFlowStoppedPayload({ ...stopped, stopId: 7, stoppedAt: null })).toEqual(stopped);
  });

  it('AC-1: accepts RULE flow questions unchanged', () => {
    const payload = { flowId: 'flow-1', projectId: 'p1', feature: 'f', step: 'RULE', jobId: 'j1',
      questions: [{ id: '2', question: 'Q1' }], approverId: null, creatorType: 'USER', creatorId: 'u1' } as const;
    expect(parseFlowQuestionsPayload(payload)).toEqual(payload);
  });

  it('AC-2: accepts FIX flow questions unchanged', () => {
    const payload = { flowId: 'flow-1', projectId: 'p1', feature: 'f', step: 'FIX', jobId: 'j1',
      questions: [{ id: '2', question: 'Q1' }], approverId: null, creatorType: 'USER', creatorId: 'u1' } as const;
    expect(parseFlowQuestionsPayload(payload)).toEqual(payload);
  });

  it('AC-5: accepts existing review steps unchanged', () => {
    for (const step of ['SPEC_REVIEW', 'PRD_REVIEW'] as const) {
      const payload = { flowId: 'flow-1', projectId: 'p1', feature: 'f', step, jobId: 'j1',
        questions: [{ id: '2', question: 'Q1' }], approverId: null, creatorType: 'USER', creatorId: 'u1' } as const;
      expect(parseFlowQuestionsPayload(payload)).toEqual(payload);
    }
  });

  it.each([
    { questions: [] },
    { questions: [{ question: 'Q' }] },
    { questions: [{ id: 2, question: 'Q' }] },
    { questions: [{ id: '1' }] },
    { questions: [{ id: '1', question: 3 }] },
  ])('AC-2: rejects malformed questions $questions', (overrides) => {
    const payload = { flowId: 'flow-1', projectId: 'p1', feature: 'f', step: 'SPEC_REVIEW', jobId: 'j1',
      questions: [{ id: '2', question: 'Q1' }], approverId: null, creatorType: 'USER', creatorId: 'u1', ...overrides };
    expect(parseFlowQuestionsPayload(payload)).toBeNull();
  });

  it('AC-3: rejects a non-review step', () => {
    expect(parseFlowQuestionsPayload({ flowId: 'flow-1', projectId: 'p1', feature: 'f', step: 'PLAN', jobId: 'j1',
      questions: [{ id: '1', question: 'Q' }], approverId: null, creatorType: 'USER', creatorId: 'u1' })).toBeNull();
  });

  it('accepts a health alert with or without provider', () => {
    const offline = { alertId: 'a', kind: 'runner_offline', runner: 'wk-mac', provider: null, expiresAt: null, heartbeat: null };
    const cred = { alertId: 'b', kind: 'credential_expiring', runner: 'wk-mac', provider: 'openai-codex', expiresAt: '2026-10-11T00:00:00.000Z', heartbeat: null };
    expect(parseHealthAlertPayload(offline)).toEqual(offline);
    expect(parseHealthAlertPayload(cred)).toEqual(cred);
    expect(parseHealthAlertPayload({ ...offline, kind: 'disk_full' })).toBeNull();
  });

  it('AC-10: a stored runner event without a heartbeat field parses with heartbeat null', () => {
    const stored = { alertId: 'a', kind: 'runner_offline', runner: 'wk-mac', provider: null, expiresAt: null };
    expect(parseHealthAlertPayload(stored)).toEqual({ ...stored, heartbeat: null });
  });

  it('AC-11: a heartbeat_missed event without a heartbeat is malformed', () => {
    const base = { alertId: 'a', kind: 'heartbeat_missed', runner: '', provider: null, expiresAt: null };
    const beacon = { ...base, heartbeat: { name: 'nightly-backup', state: 'late' } };
    // Control: the same event with a heartbeat parses, so the refusal is about the missing field.
    expect(parseHealthAlertPayload(beacon)).toEqual(beacon);
    expect(parseHealthAlertPayload(base)).toBeNull();
    expect(parseHealthAlertPayload({ ...base, heartbeat: null })).toBeNull();
  });

  it('AC-13: a heartbeat_missed event whose runner is empty answers its heartbeat name and state', () => {
    const beacon = { alertId: 'a', kind: 'heartbeat_missed', runner: '', provider: null, expiresAt: null, heartbeat: { name: 'nightly-backup', state: 'late' } };
    expect(parseHealthAlertPayload(beacon)).toEqual(beacon);
  });

  it('refuses a heartbeat that is not a name and a state of late or failed', () => {
    const base = { alertId: 'a', kind: 'heartbeat_missed', runner: '', provider: null, expiresAt: null };
    expect(parseHealthAlertPayload({ ...base, heartbeat: { name: 'nightly-backup', state: 'ok' } })).toBeNull();
    expect(parseHealthAlertPayload({ ...base, heartbeat: { name: '', state: 'late' } })).toBeNull();
    expect(parseHealthAlertPayload({ ...base, heartbeat: 'late' })).toBeNull();
  });
});

describe('parseCiTargetAddedPayload', () => {
  const valid = {
    targetId: 't1', revision: 1, secretName: 'DEPLOY_VALUE', scope: 'REPO', kind: 'GITHUB_ENVIRONMENT', repo: 'acme/app',
    environment: 'production', projectId: 'p1', actorType: 'USER', actorId: 'u1',
  };

  it('reads a payload, an empty environment included, and drops unknown fields', () => {
    expect(parseCiTargetAddedPayload(valid)).toEqual(valid);
    expect(parseCiTargetAddedPayload({ ...valid, environment: '', extra: 'x' })).toEqual({ ...valid, environment: '' });
  });

  it.each([
    ['targetId', ''], ['revision', '1'], ['revision', 1.5], ['secretName', ''], ['scope', 'ORG'], ['kind', 'OTHER'],
    ['repo', ''], ['environment', null], ['projectId', ''], ['actorType', 'SYSTEM'], ['actorId', ''],
  ])('refuses a payload whose %s is %j', (field, value) => {
    expect(parseCiTargetAddedPayload({ ...valid, [field]: value })).toBeNull();
  });

  it('refuses what is not an object', () => {
    expect(parseCiTargetAddedPayload(null)).toBeNull();
    expect(parseCiTargetAddedPayload('t1')).toBeNull();
  });
});

describe('parseOperatorActionPayload (US-010)', () => {
  const stop = {
    actionId: 'act-1', kind: 'stop_job', outcome: 'stopped', subjectId: 'job-1', subjectName: 'add-feature',
    projectId: 'p1', repo: 'acme/app', requestedById: 'u1', requestedByType: 'USER',
  };
  const restart = {
    actionId: 'act-2', kind: 'restart_runner', outcome: 'not_restarted', subjectId: 'runner-1', subjectName: 'box-1',
    projectId: null, repo: null, requestedById: null, requestedByType: null,
  };

  it('AC-7: accepts rerun failures with no requester', () => {
    const rerun = { actionId: 'act-ci', kind: 'rerun_ci', outcome: 'failed_again', subjectId: 'ci-1', subjectName: 'CI on #12',
      projectId: 'p1', repo: 'acme/web', requestedById: null, requestedByType: null };
    expect(parseOperatorActionPayload(rerun)).toEqual({ ...rerun, runner: null });
  });

  it('AC-8: rejects an unsupported rerun outcome', () => {
    const rerun = { actionId: 'act-ci', kind: 'rerun_ci', outcome: 'stopped', subjectId: 'ci-1', subjectName: 'CI on #12',
      projectId: 'p1', repo: 'acme/web', requestedById: null, requestedByType: null };
    expect(parseOperatorActionPayload(rerun)).toBeNull();
  });

  it('AC-3: accepts not_cleaned leftover stop with its runner name', () => {
    const payload = { ...stop, kind: 'stop_leftovers', outcome: 'not_cleaned', runner: 'runner-1', requestedById: null, requestedByType: null };
    expect(parseOperatorActionPayload(payload)).toEqual(payload);
  });

  it('AC-4: rejects incompatible leftover stop outcomes and kinds', () => {
    expect(parseOperatorActionPayload({ ...stop, kind: 'stop_leftovers', outcome: 'stopped', runner: 'runner-1', requestedById: null, requestedByType: null })).toBeNull();
    expect(parseOperatorActionPayload({ ...stop, kind: 'stop_job', outcome: 'not_cleaned', runner: null })).toBeNull();
  });

  it('AC-5: reads a legacy stop_job payload without runner as runner null', () => {
    expect(parseOperatorActionPayload(stop)).toEqual({ ...stop, runner: null });
  });

  it('AC-7: rejects a leftover stop without a runner', () => {
    const { runner: _runner, ...payload } = { ...stop, kind: 'stop_leftovers', outcome: 'not_cleaned', runner: null, requestedById: null, requestedByType: null };
    expect(parseOperatorActionPayload(payload)).toBeNull();
  });

  it('reads a stop and a restart with the outcomes people hear about', () => {
    expect(parseOperatorActionPayload(stop)).toEqual({ ...stop, runner: null });
    for (const outcome of ['stopped', 'not_stopped'] as const) {
      expect(parseOperatorActionPayload({ ...stop, outcome })).toEqual({ ...stop, outcome, runner: null });
    }
    expect(parseOperatorActionPayload(restart)).toEqual({ ...restart, runner: null });
  });

  it('AC-8: answers null for an unknown outcome', () => {
    expect(parseOperatorActionPayload({ ...stop, outcome: 'ended' })).toBeNull();
    expect(parseOperatorActionPayload({ ...stop, outcome: 'pending' })).toBeNull();
    expect(parseOperatorActionPayload({ ...restart, outcome: 'restarted' })).toBeNull();
    expect(parseOperatorActionPayload({ ...stop, outcome: 'exploded' })).toBeNull();
  });

  it('M1: answers null for a kind and an outcome that cannot settle together', () => {
    // A restart is only ever a failure a person hears about, and a stop never restarts anything.
    expect(parseOperatorActionPayload({ ...restart, outcome: 'stopped' })).toBeNull();
    expect(parseOperatorActionPayload({ ...restart, outcome: 'not_stopped' })).toBeNull();
    expect(parseOperatorActionPayload({ ...stop, outcome: 'not_restarted' })).toBeNull();
  });

  it('AC-8: answers null for a job without a projectId', () => {
    expect(parseOperatorActionPayload({ ...stop, projectId: null })).toBeNull();
    expect(parseOperatorActionPayload({ ...stop, projectId: '' })).toBeNull();
  });

  it('refuses what is not a payload of the event', () => {
    expect(parseOperatorActionPayload(null)).toBeNull();
    expect(parseOperatorActionPayload('act-1')).toBeNull();
    expect(parseOperatorActionPayload({ ...stop, kind: 'other_job' })).toBeNull();
    expect(parseOperatorActionPayload({ ...stop, actionId: '' })).toBeNull();
    expect(parseOperatorActionPayload({ ...stop, subjectId: '' })).toBeNull();
    expect(parseOperatorActionPayload({ ...stop, requestedByType: 'RUNNER' })).toBeNull();
  });
});

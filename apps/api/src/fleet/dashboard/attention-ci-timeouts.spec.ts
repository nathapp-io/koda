import { DASH_THRESHOLDS } from '../../common/test-helpers/fleet-dashboard';
import type { CiTimeout } from '../ci-runs/ci-run.domain';
import { OPERATOR_CHECK_IDS } from '../operator/domain/operator.domain';
import { ciTimeoutItems } from './attention-ci-timeouts';
import { buildAttention, type AttentionInput } from './attention-rules';
import { ATTENTION_KINDS } from './dashboard.types';

const NOW = new Date('2027-03-01T12:00:00.000Z');
const ENDED_AT = new Date('2027-03-01T11:30:00.000Z');

/** One stored timeout as the reader answers it: an attempt-1 run whose `test` job hit its time limit. */
const timeout = (over: Partial<CiTimeout> = {}): CiTimeout => ({
  id: 'c1',
  projectId: 'p1',
  projectSlug: 'web',
  repo: 'acme/web',
  workflow: 'CI',
  prNumber: 12,
  url: 'https://github.com/acme/web/actions/runs/1001',
  jobs: ['test'],
  blockedBy: null,
  endedAt: ENDED_AT,
  attempt: 1,
  status: 'completed',
  conclusion: 'cancelled',
  ...over,
});

const item = {
  key: 'ci_timed_out:c1',
  kind: 'ci_timed_out',
  subjectType: 'ci_run',
  subjectId: 'c1',
  subjectName: 'CI on #12',
  projectSlug: 'web',
  since: ENDED_AT.toISOString(),
} as const;

describe('ciTimeoutItems (US-006)', () => {
  it('AC-1: a row at attempt 1 answers one warning item naming the workflow and the pull request', () => {
    expect(ciTimeoutItems([timeout()])).toEqual([{
      ...item,
      severity: 'warning',
      ciRun: {
        repo: 'acme/web',
        prNumber: 12,
        url: 'https://github.com/acme/web/actions/runs/1001',
        jobs: ['test'],
        blockedBy: null,
        state: 'timed_out',
      },
    }]);
  });

  it('AC-2: attempt 2 that is not completed answers ciRun.state rerunning', () => {
    const [only] = ciTimeoutItems([timeout({ attempt: 2, status: 'in_progress', conclusion: null })]);

    expect(only).toMatchObject({ severity: 'warning', ciRun: { state: 'rerunning' } });
  });

  it('AC-3: attempt 2 that completed with failure answers an error item whose ciRun.state is failed_again', () => {
    const [only] = ciTimeoutItems([timeout({ attempt: 2, status: 'completed', conclusion: 'failure' })]);

    expect(only).toMatchObject({ severity: 'error', ciRun: { state: 'failed_again' } });
  });

  it('answers nothing for no timeout, and one item per timeout in the order it was given them', () => {
    expect(ciTimeoutItems([])).toEqual([]);
    expect(ciTimeoutItems([timeout(), timeout({ id: 'c2', prNumber: 13 }), timeout({ id: 'c3' })]).map((one) => one.key))
      .toEqual(['ci_timed_out:c1', 'ci_timed_out:c2', 'ci_timed_out:c3']);
  });

  it('carries the jobs that timed out and what blocked the rerun', () => {
    const [only] = ciTimeoutItems([timeout({ jobs: ['test', 'lint'], blockedBy: 'failure' })]);

    expect(only.ciRun).toMatchObject({ jobs: ['test', 'lint'], blockedBy: 'failure' });
  });
});

const NO_PAUSE = { runnerPaused: () => false, match: () => null };

const attentionInput = (scope: AttentionInput['scope'], ciTimeouts: CiTimeout[]): AttentionInput => ({
  scope,
  runners: [],
  heldByRunner: new Map(),
  activeJobs: [],
  pending: new Map(),
  dryRun: { queued: [], loads: new Map(), pauses: NO_PAUSE, threadsEnabled: true },
  secretStores: { health: [], bindings: [] },
  ciFailures: [],
  heartbeats: [],
  ciTimeouts,
  ignoredCancels: new Map(),
  releaseWatch: { unreleased: [], undeployed: [] },
  leftovers: [],
});

describe('buildAttention (US-006)', () => {
  it('lists the timeout item in the global scope, and in the scope the reader narrowed it to', () => {
    const global = buildAttention(attentionInput({ kind: 'global' }, [timeout()]), NOW, DASH_THRESHOLDS);
    expect(global.map((one) => one.key)).toEqual(['ci_timed_out:c1']);

    const project = buildAttention(
      attentionInput({ kind: 'project', projectId: 'p1' }, [timeout()]), NOW, DASH_THRESHOLDS,
    );
    expect(project.map((one) => one.key)).toEqual(['ci_timed_out:c1']);
  });

  it('the ninth check: OPERATOR_CHECK_IDS ends with ci_timed_out, then the two of the release watch (US-008)', () => {
    expect(OPERATOR_CHECK_IDS).toBe(ATTENTION_KINDS);
    expect(OPERATOR_CHECK_IDS).toEqual([
      'job_silent', 'job_waiting_approval', 'job_unplaceable', 'runner_unhealthy', 'secret_store_unavailable',
      'ci_sync_failed', 'heartbeat_late', 'job_long', 'ci_timed_out', 'work_unreleased', 'release_undeployed', 'job_leftover',
    ]);
    expect(OPERATOR_CHECK_IDS).toHaveLength(12);
  });
});

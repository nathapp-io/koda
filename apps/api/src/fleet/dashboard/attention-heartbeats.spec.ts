import { DASH_THRESHOLDS } from '../../common/test-helpers/fleet-dashboard';
import type { HeartbeatRecord } from '../heartbeats/domain/heartbeat.domain';
import { OPERATOR_CHECK_IDS } from '../operator/domain/operator.domain';
import { heartbeatItems } from './attention-heartbeats';
import { buildAttention, type AttentionInput } from './attention-rules';
import { ATTENTION_KINDS } from './dashboard.types';

const NOW = new Date('2027-03-01T12:00:00.000Z');

const at = (iso: string): Date => new Date(iso);

const heartbeat = (over: Partial<HeartbeatRecord> = {}): HeartbeatRecord => ({
  id: 'h1',
  name: 'nightly-backup',
  tokenHash: 'stored-hash',
  intervalSec: 3600,
  graceSec: 300,
  /** A day before the check, so a heartbeat with no ping of its own is long due. */
  expectedFrom: at('2027-02-28T12:00:00.000Z'),
  lastPingAt: null,
  lastPingOk: null,
  createdAt: at('2027-02-01T00:00:00.000Z'),
  updatedAt: at('2027-02-01T00:00:00.000Z'),
  ...over,
});

/** Pinged at 01:00: due at 01:00 + 3600 + 300 = 02:05, so `NOW` is well past it. */
const late = heartbeat({ lastPingAt: at('2027-03-01T01:00:00.000Z'), lastPingOk: true });
/** Pinged at 11:50 with a failure: due at 12:55, so `NOW` is before it. */
const failed = heartbeat({ lastPingAt: at('2027-03-01T11:50:00.000Z'), lastPingOk: false });
/** Pinged at 11:50 with a success: due at 12:55, so `NOW` is before it. */
const ok = heartbeat({ lastPingAt: at('2027-03-01T11:50:00.000Z'), lastPingOk: true });
/** Never pinged, and not due until 12:05. */
const waiting = heartbeat({ expectedFrom: at('2027-03-01T11:00:00.000Z') });

const NO_PAUSE = { runnerPaused: () => false, match: () => null };

const attentionInput = (scope: AttentionInput['scope'], heartbeats: HeartbeatRecord[]): AttentionInput => ({
  scope,
  runners: [],
  heldByRunner: new Map(),
  activeJobs: [],
  pending: new Map(),
  dryRun: { queued: [], loads: new Map(), pauses: NO_PAUSE, threadsEnabled: true },
  secretStores: { health: [], bindings: [] },
  ciFailures: [],
  heartbeats,
  ciTimeouts: [],
  ignoredCancels: new Map(),
  releaseWatch: { unreleased: [], undeployed: [] },
  leftovers: [],
});

describe('heartbeatItems (US-004)', () => {
  it('AC-1: a late heartbeat answers one item whose since is its due time and whose lastPingAt is its ping', () => {
    expect(heartbeatItems([late], NOW)).toEqual([{
      key: 'heartbeat_late:h1',
      kind: 'heartbeat_late',
      severity: 'error',
      subjectType: 'heartbeat',
      subjectId: 'h1',
      subjectName: 'nightly-backup',
      projectSlug: null,
      since: '2027-03-01T02:05:00.000Z',
      heartbeat: 'late',
      lastPingAt: '2027-03-01T01:00:00.000Z',
    }]);
  });

  it('AC-2: a failed heartbeat answers one item under the same key form, marked failed', () => {
    expect(heartbeatItems([failed], NOW)).toEqual([{
      key: 'heartbeat_late:h1',
      kind: 'heartbeat_late',
      severity: 'error',
      subjectType: 'heartbeat',
      subjectId: 'h1',
      subjectName: 'nightly-backup',
      projectSlug: null,
      since: '2027-03-01T11:50:00.000Z',
      heartbeat: 'failed',
      lastPingAt: '2027-03-01T11:50:00.000Z',
    }]);
  });

  it('AC-3: a heartbeat that is ok or waiting answers nothing', () => {
    expect(heartbeatItems([ok, waiting], NOW)).toEqual([]);
    expect(heartbeatItems([], NOW)).toEqual([]);
  });

  it('answers one item per late or failed heartbeat, in the order it was given them', () => {
    const other = heartbeat({ id: 'h2', name: 'weekly-report' });
    expect(heartbeatItems([late, ok, other, failed], NOW).map((item) => item.key)).toEqual([
      'heartbeat_late:h1', 'heartbeat_late:h2', 'heartbeat_late:h1',
    ]);
  });

  it('answers a heartbeat that was never pinged and is past its due time as late, with a null lastPingAt', () => {
    const [item] = heartbeatItems([heartbeat()], NOW);
    expect(item).toMatchObject({
      key: 'heartbeat_late:h1', heartbeat: 'late', lastPingAt: null, since: '2027-02-28T13:05:00.000Z',
    });
  });
});

describe('buildAttention (US-004)', () => {
  it('AC-4: the scope of a project answers no item of the kind heartbeat_late', () => {
    const rows = [late, heartbeat({ id: 'h2', name: 'weekly-report' })];
    const global = buildAttention(attentionInput({ kind: 'global' }, rows), NOW, DASH_THRESHOLDS);
    // Errors first, then the oldest `since`: the never-pinged heartbeat has been due the longest.
    expect(global.map((item) => item.key)).toEqual(['heartbeat_late:h2', 'heartbeat_late:h1']);

    const project = buildAttention(attentionInput({ kind: 'project', projectId: 'p1' }, rows), NOW, DASH_THRESHOLDS);
    expect(project.filter((item) => item.kind === 'heartbeat_late')).toEqual([]);
  });
});

describe('the seventh check (US-004) and the eighth (US-001)', () => {
  it('AC-5: OPERATOR_CHECK_IDS holds the heartbeats and the long jobs; ci_timed_out (US-006) is the ninth and the two release-watch checks follow it (US-008)', () => {
    expect(OPERATOR_CHECK_IDS).toBe(ATTENTION_KINDS);
    expect(OPERATOR_CHECK_IDS).toEqual([
      'job_silent', 'job_waiting_approval', 'job_unplaceable', 'runner_unhealthy', 'secret_store_unavailable',
      'ci_sync_failed', 'heartbeat_late', 'job_long', 'ci_timed_out', 'work_unreleased', 'release_undeployed', 'job_leftover',
    ]);
    expect(OPERATOR_CHECK_IDS).toHaveLength(12);
  });
});

import { afterAll, describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SnapshotEventPayload, StateEventPayload } from '@nathapp/fleet-protocol';
import { PhaseStepError } from '../executor/phase-job/phase-step-error';
import { Journal } from '../journal/journal';
import { createMemoryLogger } from '../logger';
import { assignFor } from '../../test/helpers/assign';
import { FakeExecutor } from '../../test/helpers/fake-executor';
import { FakeLogShipping } from '../../test/helpers/fake-log-shipping';
import { fakeTime } from '../../test/helpers/fake-time';
import { makeTempDirs } from '../../test/helpers/tmp';
import { JobRun, type JobRunDeps, type JobRunTuning } from './job-run';
import { RepoMutex } from './repo-mutex';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

const AGENT_PGID = 4242;
const SHA = 'f'.repeat(40);
const MISSION = 'mission/demo';
const GATES = { pid: 4444, pgid: 4444 };

async function build(status = 'completed', tuning: Partial<JobRunTuning> = {}) {
  const jobDir = await tmp.make('phase-run');
  await writeFile(join(jobDir, 'nax.stdout'), JSON.stringify({ agent: 'koda-job-phase', status, output: 'done', deniedAsks: [] }));
  const time = fakeTime();
  const journal = Journal.open(':memory:', time.now);
  const ex = new FakeExecutor();
  const deps: JobRunDeps = {
    journal, executor: ex, mutex: new RepoMutex(), uploader: { upload: async () => ({ kind: 'ok' }) },
    log: createMemoryLogger(), now: time.now, sleep: time.sleep, logs: new FakeLogShipping(),
    tuning: { statusPollMs: 2_000, killGraceMs: 30_000, ackPollMs: 250, uploadAckWaitMs: 0, logDrainTimeoutMs: 120_000, ...tuning },
  };
  const phase = { branch: MISSION, missionName: 'demo', number: 1, task: 't', model: 'p/m', timeoutSec: 900, protectedPaths: [] };
  journal.insertJob({ assign: assignFor('PHASE', { phase }), leaseEpoch: 1, repoKey: 'acme/app', jobDir });
  // The agent ends on the first tick; a gate process on the first tick after it started.
  ex.onTick = () => { ex.alive = false; };
  const row = () => journal.getJob('j1', 1);
  const events = () => journal.pendingEvents('j1', 1, 1_000);
  const lastState = () => events().filter((event) => event.type === 'state').at(-1)?.payload as StateEventPayload | undefined;
  const warnings = () => events().filter((event) => event.type === 'lifecycle').map((event) => (event.payload as { message: string }).message);
  const reported = () => events().filter((event) => event.type === 'snapshot').at(-1)?.payload as SnapshotEventPayload | undefined;
  const steps = () => ex.calls.map((call) => call.split(':')[0]).filter((name) => ['spawn', 'reap', 'endLeftovers', 'spawnGateStep', 'readPhaseReport', 'pushPhase', 'collectBundle'].includes(name ?? ''));
  return { journal, ex, time, deps, run: new JobRun(deps, 'j1', 1), row, lastState, warnings, steps, reported };
}
type Built = Awaited<ReturnType<typeof build>>;

/** A daemon that restarted while a process of the job ran. */
function adopted(b: Built, pid: number): void {
  b.ex.alive = true;
  b.journal.updateJob('j1', 1, { state: 'RUNNING', pid, pgid: pid });
}

describe('PHASE after the agent', () => {
  test('ends the leftovers, then starts the gates and journals their process', async () => {
    const b = await build();
    await b.run.start('prepare');
    expect(b.steps()).toEqual(['spawn', 'reap', 'endLeftovers', 'spawnGateStep', 'reap', 'endLeftovers', 'reap', 'reap', 'endLeftovers', 'readPhaseReport', 'pushPhase', 'collectBundle']);
    expect(b.row()).toMatchObject({ pid: GATES.pid, pgid: GATES.pgid, state: 'COMPLETED' });
    expect(b.ex.gateExits).toEqual([{ exitCode: null, timedOut: false }]);
  });

  test('records the exit code of the gate process it started', async () => {
    const b = await build();
    b.ex.gateStep = { kind: 'started', handle: { ...GATES, exited: Promise.resolve(2) } };
    await b.run.start('prepare');
    expect(b.ex.gateExits).toEqual([{ exitCode: 2, timedOut: false }]);
  });

  test('on a violation no gate process is watched', async () => {
    const b = await build();
    b.ex.gateStep = { kind: 'violations', paths: ['.github/workflows/ci.yml'], diff: 'd' };
    await b.run.start('prepare');
    expect(b.row()).toMatchObject({ pid: AGENT_PGID, state: 'COMPLETED' });
    expect(b.ex.gateExits).toEqual([]);
    expect(b.warnings()).toContain('the phase changed 1 protected path(s); no gates run');
  });

  test.each(['failed', 'timeout'])('an agent that ended %s starts no gates', async (status) => {
    const b = await build(status);
    await b.run.start('prepare');
    expect(b.steps()).not.toContain('spawnGateStep');
    expect(b.steps()).toContain('endLeftovers');
    expect(b.lastState()).toEqual({ to: 'FAILED', reason: `agent ${status}` });
  });

  test.each(['leftover processes: check failed', 'leftover processes: still running'] as const)('%s fails the job', async (reason) => {
    const b = await build();
    b.ex.leftovers = { ok: false, reason };
    await b.run.start('prepare');
    expect(b.steps()).not.toContain('spawnGateStep');
    expect(b.lastState()).toEqual({ to: 'FAILED', reason });
  });

  test('a gate step that cannot start fails the job', async () => {
    const b = await build();
    b.ex.gateStepError = new Error('git commit failed: index locked');
    await b.run.start('prepare');
    expect(b.lastState()).toEqual({ to: 'FAILED', reason: 'gates failed to start: git commit failed: index locked' });
  });

  test('a cancel during the agent still ends the leftovers and starts no gates', async () => {
    const b = await build();
    b.ex.onTick = () => { b.run.requestCancel(); };
    await b.run.start('prepare');
    expect(b.steps()).toContain('endLeftovers');
    expect(b.steps()).not.toContain('spawnGateStep');
    expect(b.lastState()?.to).toBe('CANCELLED');
  });

  test('a cancel during the gates ends the gate process and the job is CANCELLED', async () => {
    const b = await build();
    b.ex.onTick = () => {
      if (!b.ex.gateStarted) b.ex.alive = false;
      else b.run.requestCancel();
    };
    await b.run.start('prepare');
    expect(b.ex.killed).toEqual([{ pgid: GATES.pgid, signal: 'SIGTERM' }]);
    expect(b.lastState()?.to).toBe('CANCELLED');
  });
});

describe('PHASE gate time limit', () => {
  test('a gate process that hangs is ended and recorded as timed out', async () => {
    const b = await build('completed', { gateTimeoutMs: 10_000 });
    b.ex.onTick = () => { if (!b.ex.gateStarted) b.ex.alive = false; };
    b.ex.onKill = (signal) => { if (signal === 'SIGKILL') b.ex.alive = false; };
    await b.run.start('prepare');
    expect(b.ex.killed).toEqual([{ pgid: GATES.pgid, signal: 'SIGTERM' }, { pgid: GATES.pgid, signal: 'SIGKILL' }]);
    expect(b.ex.gateExits).toEqual([{ exitCode: null, timedOut: true }]);
    expect(b.warnings()).toContain('gates timed out');
    expect(b.lastState()?.to).toBe('COMPLETED');
  });

  test('the default limit is 90 minutes, counted from the start an earlier daemon recorded', async () => {
    const b = await build();
    adopted(b, GATES.pid);
    b.ex.gateStarted = true;
    b.ex.gateStepStartedAtMs = b.time.nowMs() - 90 * 60_000 + 4_000;
    b.ex.onTick = () => undefined;
    const started = b.time.nowMs();
    let killedAt = 0;
    b.ex.onKill = () => { killedAt = b.time.nowMs(); b.ex.alive = false; };
    await b.run.start('watch');
    expect(killedAt - started).toBe(4_000);
    expect(b.ex.gateExits).toEqual([{ exitCode: null, timedOut: true }]);
  });
});

describe('PHASE after a daemon restart', () => {
  test('an adopted gate process is watched, and the gates do not start again', async () => {
    const b = await build();
    adopted(b, GATES.pid);
    b.ex.gateStarted = true;
    await b.run.start('watch');
    expect(b.steps()).toEqual(['reap', 'endLeftovers', 'reap', 'reap', 'endLeftovers', 'readPhaseReport', 'pushPhase', 'collectBundle']);
    expect(b.ex.gateExits).toEqual([{ exitCode: null, timedOut: false }]);
    expect(b.lastState()?.to).toBe('COMPLETED');
  });

  test('an agent that ended while the daemon was down gets its gates', async () => {
    const b = await build();
    b.journal.updateJob('j1', 1, { state: 'RUNNING', pid: AGENT_PGID, pgid: AGENT_PGID });
    await b.run.start('finish');
    expect(b.steps()).toEqual(['reap', 'endLeftovers', 'spawnGateStep', 'reap', 'endLeftovers', 'reap', 'reap', 'endLeftovers', 'readPhaseReport', 'pushPhase', 'collectBundle']);
  });

  test('a job already uploading after its push pushes nothing and reports the same sha', async () => {
    const b = await build();
    b.journal.updateJob('j1', 1, { state: 'UPLOADING', pid: GATES.pid, pgid: GATES.pgid, resultBranch: 'mission/demo', resultSha: SHA });
    await b.run.start('finish');
    expect(b.steps()).toEqual(['reap', 'endLeftovers', 'readPhaseReport', 'collectBundle']);
    expect(b.reported()).toMatchObject({ resultBranch: 'mission/demo', resultSha: SHA, phaseResult: { outcome: 'green' } });
    expect(b.lastState()?.to).toBe('COMPLETED');
  });
});

describe('PHASE and a recycled process group', () => {
  test.each(['finish', 'watch'] as const)('%s: a group another process now holds is neither passed on nor signalled', async (from) => {
    const b = await build();
    adopted(b, AGENT_PGID);
    b.ex.procMatches = false;
    b.ex.onTick = () => { if (b.ex.gateStarted) b.ex.alive = false; };
    await b.run.start(from);
    expect(b.ex.leftoverGroups[0]).toBeNull();
    expect(b.ex.killed).toEqual([]);
    expect(b.steps()).toContain('spawnGateStep');
  });

  test('a group nobody holds any more is passed on', async () => {
    const b = await build();
    await b.run.start('prepare');
    // The agent's, the gates', and the gates' again before the push.
    expect(b.ex.leftoverGroups).toEqual([AGENT_PGID, GATES.pgid, GATES.pgid]);
  });
});

describe('PHASE after the gates', () => {
  const AFTER = ['spawnGateStep', 'reap', 'endLeftovers'];
  const afterGates = (b: Built) => b.steps().slice(b.steps().indexOf('spawnGateStep'), b.steps().indexOf('spawnGateStep') + 3);

  test.each([0, 2])('gates that exit %s: the exit is recorded, then reap and the leftovers', async (code) => {
    const b = await build();
    b.ex.gateStep = { kind: 'started', handle: { ...GATES, exited: Promise.resolve(code) } };
    await b.run.start('prepare');
    expect(afterGates(b)).toEqual(AFTER);
    expect(b.ex.calls.indexOf('recordGateExit:j1')).toBeLessThan(b.ex.calls.lastIndexOf('endLeftovers:j1'));
  });

  test('after a cancel', async () => {
    const b = await build();
    b.ex.onTick = () => { if (b.ex.gateStarted) b.run.requestCancel(); else b.ex.alive = false; };
    await b.run.start('prepare');
    expect(afterGates(b)).toEqual(AFTER);
    expect(b.lastState()?.to).toBe('CANCELLED');
  });

  test('after the time limit', async () => {
    const b = await build('completed', { gateTimeoutMs: 10_000 });
    b.ex.onTick = () => { if (!b.ex.gateStarted) b.ex.alive = false; };
    await b.run.start('prepare');
    expect(afterGates(b)).toEqual(AFTER);
  });

  test.each(['watch', 'finish'] as const)('adopted after a restart (%s)', async (from) => {
    const b = await build();
    adopted(b, GATES.pid);
    b.ex.gateStarted = true;
    if (from === 'finish') b.ex.alive = false;
    await b.run.start(from);
    expect(b.ex.calls).toContain('endLeftovers:j1');
    expect(b.lastState()?.to).toBe('COMPLETED');
  });

  test.each([false, true])('leftovers that stay fail the job (cancelled: %s)', async (cancel) => {
    const b = await build();
    b.ex.onTick = () => {
      if (!b.ex.gateStarted) { b.ex.alive = false; return; }
      b.ex.leftovers = { ok: false, reason: 'leftover processes: still running' };
      if (cancel) b.run.requestCancel(); else b.ex.alive = false;
    };
    await b.run.start('prepare');
    expect(b.lastState()).toEqual({ to: 'FAILED', reason: 'leftover processes: still running' });
  });

  test('an abandoned PHASE ends its leftovers too', async () => {
    const b = await build();
    adopted(b, GATES.pid);
    await b.run.abandon();
    expect(b.ex.calls).toContain('endLeftovers:j1');
  });

  test.each(['git settings changed', 'provider socket: still open'])('%s is the reason as it is', async (reason) => {
    const b = await build();
    b.ex.gateStepError = new PhaseStepError(reason);
    await b.run.start('prepare');
    expect(b.lastState()).toEqual({ to: 'FAILED', reason });
  });
});

describe('PHASE push', () => {
  test('a green phase is COMPLETED with its result, the pushed branch and sha', async () => {
    const b = await build();
    await b.run.start('prepare');
    expect(b.row()).toMatchObject({ resultSha: SHA, state: 'COMPLETED' });
    expect(b.reported()).toEqual({ phaseResult: b.ex.phaseResult, costSpentUsd: '0.2500', resultBranch: b.row()?.resultBranch ?? '', resultSha: SHA });
    expect(b.row()?.resultBranch).toBe(MISSION);
  });

  test('a red phase is pushed and COMPLETED', async () => {
    const b = await build();
    b.ex.phaseReport = { kind: 'judged', unavailable: null, result: { ...b.ex.phaseResult, outcome: 'red' } };
    await b.run.start('prepare');
    expect(b.steps()).toContain('pushPhase');
    expect(b.lastState()?.to).toBe('COMPLETED');
  });

  test('a phase with violations is COMPLETED and pushes nothing', async () => {
    const b = await build();
    b.ex.phaseReport = { kind: 'judged', unavailable: null, result: { ...b.ex.phaseResult, outcome: 'protected_paths', violations: ['a'] } };
    await b.run.start('prepare');
    expect(b.steps()).not.toContain('pushPhase');
    expect(b.reported()?.phaseResult?.outcome).toBe('protected_paths');
    expect(b.reported()?.resultSha).toBeUndefined();
    expect(b.lastState()?.to).toBe('COMPLETED');
  });

  test('gates that could not answer push, and the job is FAILED with the reason', async () => {
    const b = await build();
    b.ex.phaseReport = { kind: 'judged', unavailable: 'no gates configured', result: { ...b.ex.phaseResult, outcome: 'red', gatesUnavailable: true } };
    await b.run.start('prepare');
    expect(b.steps()).toContain('pushPhase');
    expect(b.lastState()).toEqual({ to: 'FAILED', reason: 'gates unavailable: no gates configured' });
  });

  test.each(['push: diverged', 'push: commit changed', 'git lfs changes are not supported'])('%s fails the job, which keeps its result', async (reason) => {
    const b = await build();
    b.ex.phasePush = { kind: 'failed', reason };
    await b.run.start('prepare');
    expect(b.lastState()).toEqual({ to: 'FAILED', reason });
    expect(b.reported()?.phaseResult).toBeDefined();
    expect(b.reported()?.resultSha).toBeUndefined();
  });

  test('a report that cannot be made fails the job and pushes nothing', async () => {
    const b = await build();
    b.ex.phaseReport = { kind: 'failed', reason: 'gates did not run' };
    await b.run.start('prepare');
    expect(b.steps()).not.toContain('pushPhase');
    expect(b.lastState()).toEqual({ to: 'FAILED', reason: 'gates did not run' });
  });

  test('a cancel before the push means no push and CANCELLED', async () => {
    const b = await build();
    b.ex.onReadPhaseReport = () => { b.run.requestCancel(); };
    await b.run.start('prepare');
    expect(b.ex.pushed).toBe(0);
    expect(b.lastState()?.to).toBe('CANCELLED');
    expect(b.row()?.resultSha).toBeNull();
  });

  test('a restart with a cancel asks what the remote holds: a commit that is there was pushed', async () => {
    const b = await build();
    adopted(b, GATES.pid);
    b.ex.gateStarted = true;
    b.ex.alive = false;
    b.journal.updateJob('j1', 1, { cancelRequestedAt: new Date(0).toISOString() });
    b.ex.phasePush = { kind: 'none', sha: SHA };
    b.ex.remoteHolds = true;
    await b.run.start('finish');
    expect(b.lastState()?.to).toBe('COMPLETED');
    expect(b.reported()).toMatchObject({ resultSha: SHA });
  });

  test('a cancel seen by the push itself is CANCELLED', async () => {
    const b = await build();
    b.ex.phasePush = { kind: 'cancelled' };
    await b.run.start('prepare');
    expect(b.lastState()?.to).toBe('CANCELLED');
  });

  test('leftovers found before the push fail the job and push nothing', async () => {
    const b = await build();
    adopted(b, GATES.pid);
    b.journal.updateJob('j1', 1, { state: 'UPLOADING' });
    b.ex.leftovers = { ok: false, reason: 'leftover processes: still running' };
    await b.run.start('finish');
    expect(b.steps()).not.toContain('pushPhase');
    expect(b.lastState()).toEqual({ to: 'FAILED', reason: 'leftover processes: still running' });
  });

  test('a halt during the push reports nothing', async () => {
    const b = await build();
    b.ex.phasePush = { kind: 'halted' };
    await b.run.start('prepare');
    expect(b.lastState()?.to).toBe('RUNNING');
    expect(b.steps()).not.toContain('collectBundle');
  });

  test('a restart after the gates runs them no second time and pushes once', async () => {
    const b = await build();
    adopted(b, GATES.pid);
    b.ex.gateStarted = true;
    b.ex.alive = false;
    await b.run.start('finish');
    expect(b.ex.calls.filter((call) => call.startsWith('spawnGateStep'))).toEqual([]);
    expect(b.ex.calls.filter((call) => call.startsWith('pushPhase'))).toHaveLength(1);
    expect(b.lastState()?.to).toBe('COMPLETED');
  });
});

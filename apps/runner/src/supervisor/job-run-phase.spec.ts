import { afterAll, describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { StateEventPayload } from '@nathapp/fleet-protocol';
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
  journal.insertJob({ assign: assignFor('PHASE'), leaseEpoch: 1, repoKey: 'acme/app', jobDir });
  // The agent ends on the first tick; a gate process on the first tick after it started.
  ex.onTick = () => { ex.alive = false; };
  const row = () => journal.getJob('j1', 1);
  const events = () => journal.pendingEvents('j1', 1, 1_000);
  const lastState = () => events().filter((event) => event.type === 'state').at(-1)?.payload as StateEventPayload | undefined;
  const warnings = () => events().filter((event) => event.type === 'lifecycle').map((event) => (event.payload as { message: string }).message);
  const steps = () => ex.calls.map((call) => call.split(':')[0]).filter((name) => ['spawn', 'reap', 'endLeftovers', 'spawnGateStep', 'collectBundle'].includes(name ?? ''));
  return { journal, ex, time, run: new JobRun(deps, 'j1', 1), row, lastState, warnings, steps };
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
    expect(b.steps()).toEqual(['spawn', 'reap', 'endLeftovers', 'spawnGateStep', 'reap', 'collectBundle']);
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
    expect(b.steps()).toEqual(['reap', 'collectBundle']);
    expect(b.ex.calls).not.toContain('endLeftovers:j1');
    expect(b.ex.gateExits).toEqual([{ exitCode: null, timedOut: false }]);
    expect(b.lastState()?.to).toBe('COMPLETED');
  });

  test('an agent that ended while the daemon was down gets its gates', async () => {
    const b = await build();
    b.journal.updateJob('j1', 1, { state: 'RUNNING', pid: AGENT_PGID, pgid: AGENT_PGID });
    await b.run.start('finish');
    expect(b.steps()).toEqual(['reap', 'endLeftovers', 'spawnGateStep', 'reap', 'collectBundle']);
  });

  test('a job already uploading runs nothing again', async () => {
    const b = await build();
    b.journal.updateJob('j1', 1, { state: 'UPLOADING', pid: GATES.pid, pgid: GATES.pgid });
    await b.run.start('finish');
    expect(b.steps()).toEqual(['collectBundle']);
  });
});

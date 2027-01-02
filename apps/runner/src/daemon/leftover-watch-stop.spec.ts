import { describe, expect, test } from 'bun:test';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import type { MarkedProcess } from '../executor/job-processes';
import { Journal } from '../journal/journal';
import { createMemoryLogger } from '../logger';
import { LeftoverWatch, type LeftoverWatchDeps } from './leftover-watch';

const proc = (pid: number, jobIds = ['job-1'], program = 'node'): MarkedProcess => ({ pid, jobIds, program });

function addJob(journal: Journal, jobId: string, leaseEpoch: number, done: boolean): void {
  const assign: AssignPayload = {
    jobId, command: 'RUN',
    repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: 'https://github.com/acme/app.git' },
    ref: 'main', feature: 'feat', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
    gitIdentity: { name: 'bot', email: 'bot@x' },
  };
  journal.insertJob({ assign, leaseEpoch, repoKey: 'acme/app', jobDir: `/w/.jobs/${jobId}` });
  if (done) journal.markDone(jobId, leaseEpoch);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Virtual sleeps resolve immediately; enough microtasks for the entire bounded seven-second pass, with no timers. */
async function flush(): Promise<void> {
  for (let i = 0; i < 500; i += 1) await Promise.resolve();
}

function harness(overrides: Partial<LeftoverWatchDeps> = {}) {
  const journal = Journal.open(':memory:');
  addJob(journal, 'job-1', 1, true);
  const log = createMemoryLogger();
  let now = 0;
  let listings = 0;
  const signals: { pid: number; signal: string; at: number }[] = [];
  const sleeps: number[] = [];
  const watch = new LeftoverWatch({
    journal, log, inheritedJobIds: new Set(),
    nowMs: () => now,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
    signal: (pid, signal) => { signals.push({ pid, signal, at: now }); },
    ...overrides,
    list: () => { listings += 1; return (overrides.list ?? (async () => []))(); },
  });
  return {
    watch, journal, log, signals, sleeps,
    get now() { return now; },
    get listings() { return listings; },
    warnings: () => log.lines.filter((line) => line.level === 'warn'),
    passes: () => log.lines.filter((line) => line.message === 'leftover watch: stop pass'),
  };
}

describe('LeftoverWatch.stop (US-006)', () => {
  test('AC-1: SIGTERM is sent once per marked pid, never to a group or an unrelated process', async () => {
    const h = harness({ list: async () => h.listings <= 3 ? [proc(101), proc(102), proc(103, ['other'])] : [] });
    h.watch.stop(['job-1']);
    await flush();
    expect(h.signals).toEqual([
      { pid: 101, signal: 'SIGTERM', at: 0 }, { pid: 102, signal: 'SIGTERM', at: 0 },
    ]);
    expect(h.passes()).toHaveLength(1);
    expect(h.listings).toBe(6); // three occupied, two empty, immediate re-look
    await h.watch.close();
  });

  test('AC-2: a shared marker of an unfinished job protects only that process', async () => {
    const h = harness({ list: async () => h.listings === 1 ? [proc(101, ['job-1', 'running']), proc(102)] : [] });
    addJob(h.journal, 'running', 1, false);
    h.watch.stop(['job-1']);
    await flush();
    expect(h.signals).toEqual([{ pid: 102, signal: 'SIGTERM', at: 0 }]);
    expect(h.passes()).toHaveLength(1);
    await h.watch.close();
  });

  test('AC-3: a surviving process gets SIGKILL at 5000 ms, not before', async () => {
    const h = harness({ list: async () => h.signals.some((sent) => sent.signal === 'SIGKILL') ? [] : [proc(101)] });
    h.watch.stop(['job-1']);
    await flush();
    expect(h.signals).toEqual([
      { pid: 101, signal: 'SIGTERM', at: 0 }, { pid: 101, signal: 'SIGKILL', at: 5000 },
    ]);
    expect(h.sleeps.every((ms) => ms === 250)).toBe(true);
    expect(h.passes()).toHaveLength(1);
    await h.watch.close();
  });

  test('AC-4: the journal is read after listing and any unfinished epoch prevents all signals', async () => {
    const h = harness({ list: async () => {
      if (h.listings === 1) addJob(h.journal, 'job-1', 2, false);
      return [proc(101)];
    } });
    h.watch.stop(['job-1']);
    await flush();
    expect(h.listings).toBe(2); // aborted pass then re-look
    expect(h.signals).toEqual([]);
    expect(h.warnings()).toHaveLength(1);
    expect(h.warnings()[0]?.fields.jobId).toBe('job-1');
    await h.watch.close();
  });

  test('AC-5: a retry appearing after TERM prevents KILL at the grace deadline', async () => {
    const h = harness({ list: async () => {
      if (h.now === 5000 && h.listings === 21) addJob(h.journal, 'job-1', 2, false);
      return [proc(101)];
    } });
    h.watch.stop(['job-1']);
    await flush();
    expect(h.signals).toEqual([{ pid: 101, signal: 'SIGTERM', at: 0 }]);
    expect(h.now).toBe(5000);
    expect(h.warnings()).toHaveLength(1);
    expect(h.warnings()[0]?.fields.jobId).toBe('job-1');
    await h.watch.close();
  });

  test('AC-6: a survivor ends the pass at 7000 ms with one warning naming the job', async () => {
    const h = harness({ list: async () => [proc(101)] });
    h.watch.stop(['job-1']);
    await flush();
    expect(h.now).toBe(7000);
    expect(h.signals).toEqual([
      { pid: 101, signal: 'SIGTERM', at: 0 }, { pid: 101, signal: 'SIGKILL', at: 5000 },
    ]);
    expect(h.warnings()).toHaveLength(1);
    expect(h.warnings()[0]?.fields.jobId).toBe('job-1');
    expect(h.passes()).toHaveLength(1);
    await h.watch.close();
  });

  test('AC-7: a rejected listing warns once, ends that pass and continues with the next job', async () => {
    const h = harness({ list: async () => {
      if (h.listings === 1) return [proc(101)];
      if (h.listings === 2) throw new Error('ps unavailable');
      if (h.listings === 4) return [proc(201, ['job-2'])];
      return [];
    } });
    h.watch.stop(['job-1', 'job-2']);
    await flush();
    expect(h.signals).toEqual([
      { pid: 101, signal: 'SIGTERM', at: 0 }, { pid: 201, signal: 'SIGTERM', at: 250 },
    ]);
    expect(h.warnings()).toHaveLength(1);
    expect(h.warnings()[0]?.fields.jobId).toBe('job-1');
    expect(h.passes().map((line) => line.fields.jobId)).toEqual(['job-1', 'job-2']);
    await h.watch.close();
  });

  test('a listing outage persisting into the immediate re-look emits only the stop warning', async () => {
    const h = harness({ list: async () => { throw new Error('ps unavailable'); } });
    h.watch.stop(['job-1']);
    await flush();
    expect(h.listings).toBe(2);
    expect(h.warnings()).toHaveLength(1);
    expect(h.warnings()[0]?.fields.jobId).toBe('job-1');
    expect(h.signals).toEqual([]);
    expect(h.watch.next()).toBeUndefined();
    await h.watch.close();
  });

  test('AC-8: one empty listing cannot finish a pass and a later process resets the empty streak', async () => {
    const h = harness({ list: async () => h.listings === 2 ? [proc(101)] : [] });
    h.watch.stop(['job-1']);
    await flush();
    expect(h.signals).toEqual([{ pid: 101, signal: 'SIGTERM', at: 250 }]);
    expect(h.listings).toBe(5); // empty, occupied, empty, empty, re-look
    expect(h.now).toBe(750);
    expect(h.passes()).toHaveLength(1);
    await h.watch.close();
  });

  test('AC-9: the same id arriving twice during its pass is queued exactly once after it', async () => {
    const gate = deferred<MarkedProcess[]>();
    const h = harness({ list: () => h.listings === 1 ? gate.promise : Promise.resolve([]) });
    h.watch.stop(['job-1', 'job-1']);
    await Promise.resolve();
    expect(h.listings).toBe(1);
    h.watch.stop(['job-1']);
    h.watch.stop(['job-1']);
    gate.resolve([]);
    await flush();
    expect(h.passes().map((line) => line.fields.jobId)).toEqual(['job-1', 'job-1']);
    expect(h.listings).toBe(6);
    await h.watch.close();
  });

  test('AC-10: ../other starts no listing', async () => {
    const h = harness();
    h.watch.stop(['../other']);
    await flush();
    expect(h.listings).toBe(0);
    expect(h.passes()).toHaveLength(0);
    expect(h.signals).toEqual([]);
    await h.watch.close();
  });

  test('AC-11: the immediate re-look replaces the old report after the process ends', async () => {
    const h = harness({ list: async () => h.signals.length === 0 ? [proc(101)] : [] });
    await h.watch.look();
    expect(h.watch.next()).toEqual([{ jobId: 'job-1', processes: 1, programs: ['node'] }]);
    h.watch.stop(['job-1']);
    await flush();
    expect(h.signals).toHaveLength(1);
    expect(h.watch.next()).toEqual([]);
    expect(h.listings).toBe(5);
    await h.watch.close();
  });

  test('AC-12: the pass log names the job, unique process count and program names', async () => {
    const h = harness({ list: async () => h.listings <= 2 ? [proc(101), proc(102, ['job-1'], 'bun'), proc(103, ['other'], 'sh')] : [] });
    h.watch.stop(['job-1']);
    await flush();
    expect(h.passes()).toHaveLength(1);
    expect(h.passes()[0]?.fields).toMatchObject({ jobId: 'job-1', processes: 2, programs: ['bun', 'node'] });
    await h.watch.close();
  });

  test('AC-13: close fences a pending stop listing, its queued work and all journal reads', async () => {
    const gate = deferred<MarkedProcess[]>();
    const reads: string[] = [];
    const h = harness({
      list: () => gate.promise,
      journal: { jobsById: (id) => { reads.push(id); return []; } },
    });
    h.watch.stop(['job-1', 'job-2']);
    await Promise.resolve();
    expect(h.listings).toBe(1);
    let closed = false;
    const closing = h.watch.close().then(() => { closed = true; });
    h.journal.close(); // callers need not await close before closing their journal
    await Promise.resolve();
    expect(closed).toBe(false);
    gate.resolve([proc(101)]);
    await closing;
    h.watch.stop(['job-3']);
    await h.watch.look();
    expect(closed).toBe(true);
    expect(reads).toEqual([]);
    expect(h.signals).toEqual([]);
    expect(h.listings).toBe(1);
  });

  test('AC-14: inherited markers protect both their own job and any shared process', async () => {
    const h = harness({
      inheritedJobIds: new Set(['inherited']),
      list: async () => h.listings === 1 ? [proc(101, ['job-1', 'inherited']), proc(102), proc(103, ['inherited'])] : [],
    });
    h.watch.stop(['job-1', 'inherited']);
    await flush();
    expect(h.signals).toEqual([{ pid: 102, signal: 'SIGTERM', at: 0 }]);
    expect(h.passes()).toHaveLength(2);
    await h.watch.close();
  });

  test('close interrupts an in-flight pause immediately without another listing or journal read', async () => {
    const paused = deferred<void>();
    let aborted = false;
    let reads = 0;
    const h = harness({
      list: async () => [proc(101)],
      journal: { jobsById: () => { reads += 1; return []; } },
      sleep: (_ms, signal) => new Promise<void>((resolve) => {
        signal?.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true });
        paused.resolve();
      }),
    });
    h.watch.stop(['job-1']);
    await paused.promise;
    const before = reads;
    await h.watch.close();
    expect(aborted).toBe(true);
    expect(reads).toBe(before);
    expect(h.listings).toBe(1);
    expect(h.signals).toEqual([{ pid: 101, signal: 'SIGTERM', at: 0 }]);
  });

  test('shared finished markers can be signalled but protected marked processes are not empty listings', async () => {
    const h = harness({ list: async () => [
      ...(h.signals.some((sent) => sent.signal === 'SIGKILL') ? [] : [proc(101, ['job-1', 'other-done'])]),
      proc(102, ['job-1', 'running']),
    ] });
    addJob(h.journal, 'other-done', 1, true);
    addJob(h.journal, 'running', 1, false);
    h.watch.stop(['job-1']);
    await flush();
    expect(h.signals).toEqual([
      { pid: 101, signal: 'SIGTERM', at: 0 }, { pid: 101, signal: 'SIGKILL', at: 5000 },
    ]);
    expect(h.now).toBe(7000);
    expect(h.warnings()).toHaveLength(1);
    await h.watch.close();
  });

  test('each signal re-checks the journal synchronously, including a retry inserted by the previous signal', async () => {
    const attempts: number[] = [];
    const h = harness({
      list: async () => [proc(101), proc(102)],
      signal: (pid) => { attempts.push(pid); addJob(h.journal, 'job-1', 2, false); },
    });
    h.watch.stop(['job-1']);
    await flush();
    expect(attempts).toEqual([101]);
    expect(h.warnings()).toHaveLength(1);
    await h.watch.close();
  });

  test('a close called by one signal fences the remaining signals in the same listing', async () => {
    const attempts: number[] = [];
    let reads = 0;
    const h = harness({
      list: async () => [proc(101), proc(102)],
      journal: { jobsById: () => { reads += 1; return []; } },
      signal: (pid) => { attempts.push(pid); void h.watch.close(); },
    });
    h.watch.stop(['job-1']);
    await flush();
    expect(attempts).toEqual([101]);
    expect(reads).toBe(2); // pass guard and first target only
    expect(h.listings).toBe(1);
    await h.watch.close();
  });

  test('a stop queued during a look is serialized and the final report cannot be stale', async () => {
    const gate = deferred<MarkedProcess[]>();
    const h = harness({ list: () => h.listings === 1 ? gate.promise : Promise.resolve(h.signals.length ? [] : [proc(101)]) });
    const looking = h.watch.look();
    h.watch.stop(['job-1']);
    expect(h.listings).toBe(1);
    gate.resolve([proc(101)]);
    await looking;
    expect(h.signals).toEqual([{ pid: 101, signal: 'SIGTERM', at: 0 }]);
    expect(h.watch.next()).toEqual([]);
    expect(h.listings).toBe(5);
    await h.watch.close();
  });

  test('signal failure is ignored and the next listing decides, with no repeated TERM', async () => {
    const attempts: number[] = [];
    const h = harness({
      list: async () => h.listings < 3 ? [proc(101)] : [],
      signal: (pid) => { attempts.push(pid); throw new Error('already gone'); },
    });
    h.watch.stop(['job-1']);
    await flush();
    expect(attempts).toEqual([101]);
    expect(h.warnings()).toEqual([]);
    expect(h.listings).toBe(5);
    expect(h.passes()).toHaveLength(1);
    await h.watch.close();
  });

  /**
   * Review B7: the look that follows a pass reads the journal to build its report, and that read can fail. Nothing
   * of it may escape — the daemon starts this work with `void` — the report that was there stays, one warning is
   * logged, and a later look works again.
   */
  test('a journal that cannot be read during the look after a pass warns, keeps the report and lets the watch go on', async () => {
    let broken = false;
    let breakAfterPass = true;
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    const h = harness({
      list: async () => {
        // The pass is over once it logged its end: the listing from here on is the look that follows it, and it
        // still sees a marked process — another job's — so building the report reads the journal again.
        if (h.passes().length > 0 && breakAfterPass) broken = true;
        return h.signals.length === 0 ? [proc(101)] : [proc(201, ['job-2'])];
      },
      journal: {
        jobsById: (jobId) => {
          if (broken) throw new Error('journal is closed');
          return h.journal.jobsById(jobId);
        },
      },
    });
    try {
      await h.watch.look();
      expect(h.watch.next()).toEqual([{ jobId: 'job-1', processes: 1, programs: ['node'] }]);
      h.watch.settle(503);

      h.watch.stop(['job-1']);
      await flush();

      expect(h.signals).toEqual([{ pid: 101, signal: 'SIGTERM', at: 0 }]);
      expect(h.warnings().map((line) => line.message)).toEqual(['leftover watch: report failed']);
      expect(h.watch.next()).toEqual([{ jobId: 'job-1', processes: 1, programs: ['node'] }]);
      expect(rejections).toEqual([]);

      // A journal that can be read again is reported as it always was.
      broken = false;
      breakAfterPass = false;
      await h.watch.look();
      expect(h.watch.next()).toEqual([{ jobId: 'job-2', processes: 1, programs: ['node'] }]);
      await h.watch.close();
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  test('a host that slept through the grace still sends SIGKILL before the pass gives up', async () => {
    let clock = 0;
    const h = harness({
      nowMs: () => clock,
      // The first pause takes an hour, as it does when the host sleeps.
      sleep: async (ms) => { clock += clock === 0 ? 3_600_000 : ms; },
      list: async () => h.signals.some((sent) => sent.signal === 'SIGKILL') ? [] : [proc(101)],
    });
    h.watch.stop(['job-1']);
    await flush();
    expect(h.signals.map((sent) => sent.signal)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(h.warnings()).toHaveLength(0);
    await h.watch.close();
  });
});

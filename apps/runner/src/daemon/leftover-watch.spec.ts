import { describe, expect, test } from 'bun:test';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import type { MarkedProcess } from '../executor/job-processes';
import { Journal } from '../journal/journal';
import { createMemoryLogger, type MemoryLogger } from '../logger';
import { LeftoverWatch, LEFTOVER_JOBS_MAX, type LeftoverWatchDeps } from './leftover-watch';

const assign = (jobId: string): AssignPayload => ({
  jobId, command: 'RUN',
  repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: 'https://github.com/acme/app.git' },
  ref: 'main', feature: 'feat', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
  gitIdentity: { name: 'bot', email: 'bot@x' },
});

/** A real in-memory journal row; `done` marks it finished with a `doneAt`. */
function addJob(journal: Journal, jobId: string, leaseEpoch: number, done: boolean): void {
  journal.insertJob({ assign: assign(jobId), leaseEpoch, repoKey: 'acme/app', jobDir: `/w/.jobs/${jobId}` });
  if (done) journal.markDone(jobId, leaseEpoch);
}

const proc = (pid: number, jobIds: string[], program: string): MarkedProcess => ({ pid, jobIds, program });

interface WatchInput extends Partial<Omit<LeftoverWatchDeps, 'list'>> {
  readonly list: () => Promise<readonly MarkedProcess[]>;
}

function makeWatch(input: WatchInput, log?: MemoryLogger): LeftoverWatch {
  return new LeftoverWatch({
    journal: Journal.open(':memory:'),
    inheritedJobIds: new Set(),
    log: log ?? createMemoryLogger(),
    ...input,
  });
}

describe('LeftoverWatch (US-004)', () => {
  test('AC-1: next() answers the finished job with the count and the sorted programs of its marked processes', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-1', 1, true);
    const watch = makeWatch({ journal, list: async () => [proc(101, ['job-1'], 'node'), proc(102, ['job-1'], 'bun')] });

    await watch.look();

    expect(watch.next()).toEqual([{ jobId: 'job-1', processes: 2, programs: ['bun', 'node'] }]);
  });

  test('AC-2: next() answers an empty list after a look that found nothing', async () => {
    const watch = makeWatch({ list: async () => [] });

    await watch.look();

    expect(watch.next()).toEqual([]);
  });

  test('AC-3: look leaves out a job whose older journal row has a doneAt and whose newer row has none', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-1', 1, true);
    addJob(journal, 'job-1', 2, false);
    const watch = makeWatch({ journal, list: async () => [proc(101, ['job-1'], 'node')] });

    await watch.look();

    expect(watch.next()).toEqual([]);
  });

  test('AC-4: look reports a job that has no row in the journal', async () => {
    const journal = Journal.open(':memory:');
    const watch = makeWatch({ journal, list: async () => [proc(101, ['job-1'], 'node')] });

    await watch.look();

    expect(watch.next()).toEqual([{ jobId: 'job-1', processes: 1, programs: ['node'] }]);
  });

  test('AC-5: look leaves out a process that carries the markers of a finished job and of a job that is not finished', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'done', 1, true);
    addJob(journal, 'running', 1, false);
    const watch = makeWatch({
      journal,
      list: async () => [proc(101, ['done', 'running'], 'node'), proc(102, ['done'], 'bun')],
    });

    await watch.look();

    expect(watch.next()).toEqual([{ jobId: 'done', processes: 1, programs: ['bun'] }]);
  });

  test('AC-6: an entry with processes of 7 different programs names the first 5 in alphabetical order', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-1', 1, true);
    const programs = ['g', 'a', 'f', 'b', 'e', 'c', 'd'];
    const watch = makeWatch({
      journal,
      list: async () => programs.map((program, index) => proc(100 + index, ['job-1'], program)),
    });

    await watch.look();

    expect(watch.next()).toEqual([{ jobId: 'job-1', processes: 7, programs: ['a', 'b', 'c', 'd', 'e'] }]);
  });

  test('AC-7: look reports the 100 lowest job ids when 101 finished jobs have marked processes', async () => {
    const journal = Journal.open(':memory:');
    const ids = Array.from({ length: 101 }, (_, index) => `job-${String(index).padStart(3, '0')}`);
    for (const id of ids) addJob(journal, id, 1, true);
    const watch = makeWatch({ journal, list: async () => ids.map((id, index) => proc(1000 + index, [id], 'node')) });

    await watch.look();
    const report = watch.next();

    expect(LEFTOVER_JOBS_MAX).toBe(100);
    expect(report).toHaveLength(100);
    expect(report?.[0]?.jobId).toBe('job-000');
    expect(report?.[99]?.jobId).toBe('job-099');
    expect(report?.some((entry) => entry.jobId === 'job-100')).toBe(false);
  });

  test('AC-8: next() answers undefined after settle(200) until the next look', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-1', 1, true);
    const watch = makeWatch({ journal, list: async () => [proc(101, ['job-1'], 'node')] });

    await watch.look();
    expect(watch.next()).toEqual([{ jobId: 'job-1', processes: 1, programs: ['node'] }]);
    watch.settle(200);
    expect(watch.next()).toBeUndefined();

    await watch.look();
    expect(watch.next()).toEqual([{ jobId: 'job-1', processes: 1, programs: ['node'] }]);
  });

  test('AC-9: next() answers the same report again after settle(503)', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-1', 1, true);
    const watch = makeWatch({ journal, list: async () => [proc(101, ['job-1'], 'node')] });

    await watch.look();
    const first = watch.next();
    watch.settle(503);

    expect(watch.next()).toEqual(first);
    expect(watch.next()).toEqual([{ jobId: 'job-1', processes: 1, programs: ['node'] }]);
  });

  test('AC-10: settle(200) keeps a report of a look that ended after the request was built', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-1', 1, true);
    let looks = 0;
    const watch = makeWatch({
      journal,
      list: async () => {
        looks += 1;
        return looks === 1 ? [proc(101, ['job-1'], 'node')] : [proc(101, ['job-1'], 'node'), proc(102, ['job-1'], 'bun')];
      },
    });

    await watch.look();
    const carried = watch.next();
    await watch.look();
    watch.settle(200);

    expect(carried).toEqual([{ jobId: 'job-1', processes: 1, programs: ['node'] }]);
    expect(watch.next()).toEqual([{ jobId: 'job-1', processes: 2, programs: ['bun', 'node'] }]);
  });

  test('AC-11: two looks in a row whose listing rejects log one warning and leave next() at undefined', async () => {
    const log = createMemoryLogger();
    const watch = makeWatch({ log, list: async () => { throw new Error('ps exited 1'); } }, log);

    await watch.look();
    await watch.look();

    expect(log.lines.filter((line) => line.level === 'warn')).toHaveLength(1);
    expect(watch.next()).toBeUndefined();
  });

  test('AC-12: two calls of look during a running one start one more listing after it', async () => {
    let listings = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const watch = makeWatch({
      list: async () => {
        listings += 1;
        if (listings === 1) await gate;
        return [];
      },
    });

    const first = watch.look();
    const second = watch.look();
    const third = watch.look();
    release();
    await Promise.all([first, second, third]);

    expect(listings).toBe(2);
  });

  test('AC-13: look leaves out a process with the marker of an inherited job', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-inherited', 1, true);
    addJob(journal, 'job-other', 1, true);
    const watch = makeWatch({
      journal,
      inheritedJobIds: new Set(['job-inherited']),
      list: async () => [
        proc(101, ['job-inherited'], 'node'),
        proc(102, ['job-inherited', 'job-other'], 'bun'),
        proc(103, ['job-other'], 'node'),
      ],
    });

    await watch.look();

    expect(watch.next()).toEqual([{ jobId: 'job-other', processes: 1, programs: ['node'] }]);
  });

  test('AC-14: look leaves out a job id of 65 characters', async () => {
    const journal = Journal.open(':memory:');
    const longId = 'j'.repeat(65);
    addJob(journal, longId, 1, true);
    addJob(journal, 'job-ok', 1, true);
    const watch = makeWatch({
      journal,
      list: async () => [proc(101, [longId], 'node'), proc(102, ['job-ok'], 'bun')],
    });

    await watch.look();

    expect(watch.next()).toEqual([{ jobId: 'job-ok', processes: 1, programs: ['bun'] }]);
  });

  test('AC-15: close during a pending listing resolves, and the journal is not read after it was called', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-1', 1, true);
    let release: (processes: MarkedProcess[]) => void = () => {};
    const pendingListing = new Promise<MarkedProcess[]>((resolve) => { release = resolve; });
    const reads: string[] = [];
    const watch = makeWatch({
      journal: { jobsById: (jobId) => { reads.push(jobId); return journal.jobsById(jobId); } },
      list: () => pendingListing,
    });

    const looking = watch.look();
    let closed = false;
    const closing = watch.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);

    release([proc(101, ['job-1'], 'node')]);
    await Promise.all([looking, closing]);

    expect(closed).toBe(true);
    expect(reads).toEqual([]);
    expect(watch.next()).toBeUndefined();
  });

  test('a process with the markers of two finished jobs counts for each of them', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-a', 1, true);
    addJob(journal, 'job-b', 1, true);
    const watch = makeWatch({ journal, list: async () => [proc(101, ['job-a', 'job-b'], 'node')] });

    await watch.look();

    expect(watch.next()).toEqual([
      { jobId: 'job-a', processes: 1, programs: ['node'] },
      { jobId: 'job-b', processes: 1, programs: ['node'] },
    ]);
  });

  test('entries are sorted by job id as text and an empty program name is left out', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-b', 1, true);
    addJob(journal, 'job-a', 1, true);
    const watch = makeWatch({
      journal,
      list: async () => [proc(101, ['job-b'], 'node'), proc(102, ['job-a'], ''), proc(103, ['job-a'], 'bun')],
    });

    await watch.look();

    expect(watch.next()).toEqual([
      { jobId: 'job-a', processes: 2, programs: ['bun'] },
      { jobId: 'job-b', processes: 1, programs: ['node'] },
    ]);
  });

  test('a newer look replaces a report that was not sent', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-1', 1, true);
    let looks = 0;
    const watch = makeWatch({
      journal,
      list: async () => {
        looks += 1;
        return looks === 1 ? [] : [proc(101, ['job-1'], 'node')];
      },
    });

    await watch.look();
    await watch.look();

    expect(watch.next()).toEqual([{ jobId: 'job-1', processes: 1, programs: ['node'] }]);
  });

  test('settle(null), settle(400) and settle(413) of a carried report', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-1', 1, true);
    const watch = makeWatch({ journal, list: async () => [proc(101, ['job-1'], 'node')] });
    const expected = [{ jobId: 'job-1', processes: 1, programs: ['node'] }];

    await watch.look();
    expect(watch.next()).toEqual(expected);
    watch.settle(null);
    expect(watch.next()).toEqual(expected);

    for (const status of [400, 413]) {
      expect(watch.next()).toEqual(expected);
      watch.settle(status);
      expect(watch.next()).toBeUndefined();
      await watch.look();
    }
  });

  test('settle(200) without a next() call keeps the report pending', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-1', 1, true);
    const watch = makeWatch({ journal, list: async () => [proc(101, ['job-1'], 'node')] });

    await watch.look();
    watch.settle(200);

    expect(watch.next()).toEqual([{ jobId: 'job-1', processes: 1, programs: ['node'] }]);
  });

  test('a rejected listing keeps the stored report and a later listing works again', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-1', 1, true);
    const log = createMemoryLogger();
    let fail = false;
    const watch = makeWatch({
      journal,
      log,
      list: async () => {
        if (fail) throw new Error('ps exited 1');
        return [proc(101, ['job-1'], 'node')];
      },
    }, log);
    const expected = [{ jobId: 'job-1', processes: 1, programs: ['node'] }];

    await watch.look();
    expect(watch.next()).toEqual(expected);
    watch.settle(503);
    fail = true;
    await watch.look();
    expect(watch.next()).toEqual(expected);
    expect(log.lines.filter((line) => line.level === 'warn')).toHaveLength(1);

    fail = false;
    await watch.look();
    fail = true;
    await watch.look();
    expect(log.lines.filter((line) => line.level === 'warn')).toHaveLength(2);
  });

  test('close before any look starts nothing, and a look after close does not list', async () => {
    let listings = 0;
    const watch = makeWatch({ list: async () => { listings += 1; return []; } });

    await watch.close();
    await watch.look();

    expect(listings).toBe(0);
    expect(watch.next()).toBeUndefined();
  });

  /**
   * Review B7: the journal is read while the report is built, so a look can fail after its listing worked. The
   * report that was pending stays, one warning is logged, and the watch goes on — nothing of it leaves the call.
   */
  test('a journal read that fails during a look keeps the stored report, warns once and works again', async () => {
    const journal = Journal.open(':memory:');
    addJob(journal, 'job-1', 1, true);
    const log = createMemoryLogger();
    let broken = false;
    const watch = makeWatch({
      journal: { jobsById: (jobId) => { if (broken) throw new Error('journal is closed'); return journal.jobsById(jobId); } },
      log,
      list: async () => [proc(101, ['job-1'], 'node')],
    }, log);
    const expected = [{ jobId: 'job-1', processes: 1, programs: ['node'] }];

    await watch.look();
    expect(watch.next()).toEqual(expected);
    watch.settle(503);

    broken = true;
    await expect(watch.look()).resolves.toBeUndefined();
    expect(watch.next()).toEqual(expected);
    expect(log.lines.filter((line) => line.level === 'warn').map((line) => line.message))
      .toEqual(['leftover watch: report failed']);

    broken = false;
    await watch.look();
    expect(watch.next()).toEqual(expected);
  });

  test('close resolves at once when no look is running', async () => {
    const watch = makeWatch({ list: async () => [] });
    await expect(watch.close()).resolves.toBeUndefined();
  });
});

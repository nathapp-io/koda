import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isNaxSandboxed } from '../../../test/helpers/test-environment';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { waitFor } from '../../../test/helpers/wait';
import { isProcessAlive } from '../nax-process';
import { canListProcesses, commandOutput, endLeftovers, lineage, type ProcessEntry } from './leftover-processes';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

async function folders() {
  const base = await realpath(await tmp.make('leftovers'));
  const repo = join(base, 'repo');
  const outside = join(base, 'outside');
  await mkdir(join(repo, 'sub dir-é'), { recursive: true });
  await mkdir(outside, { recursive: true });
  return { base, repo, outside };
}

/** A process of this spec's own, in its own group, as `setsid` would start it. */
const sleeper = (cwd: string, argv: readonly string[] = ['sleep', '60']) =>
  Bun.spawn([...argv], { cwd, detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });

async function end(...procs: ReturnType<typeof sleeper>[]): Promise<void> {
  for (const proc of procs) {
    proc.kill('SIGKILL');
    await proc.exited;
  }
}

// Real processes: the listing needs `ps` and `lsof` or `/proc`, which a nax session sandbox refuses.
describe.skipIf(isNaxSandboxed())('endLeftovers with real processes', () => {
  test('ends a process that works inside the clone, and not one outside it', async () => {
    const { repo, outside } = await folders();
    const inside = sleeper(join(repo, 'sub dir-é'));
    const other = sleeper(outside);
    try {
      expect(await endLeftovers({ repoDir: repo, pgid: null, selfPid: process.pid })).toEqual({ ok: true, ended: 1 });
      await inside.exited;
      expect(inside.signalCode).toBe('SIGTERM');
      expect(isProcessAlive(other.pid)).toBe(true);
    } finally {
      await end(inside, other);
    }
  });

  test('finds the clone through a symlinked path', async () => {
    const { base, repo } = await folders();
    await symlink(repo, join(base, 'link'));
    const inside = sleeper(repo);
    try {
      expect(await endLeftovers({ repoDir: join(base, 'link'), pgid: null, selfPid: process.pid })).toEqual({ ok: true, ended: 1 });
    } finally {
      await end(inside);
    }
  });

  test('ends a process of the job process group that works elsewhere', async () => {
    const { repo, outside } = await folders();
    const grouped = sleeper(outside);
    try {
      expect(await endLeftovers({ repoDir: repo, pgid: grouped.pid, selfPid: process.pid })).toEqual({ ok: true, ended: 1 });
      await grouped.exited;
    } finally {
      await end(grouped);
    }
  });

  test('a process that ignores SIGTERM is killed after the grace time', async () => {
    const { repo } = await folders();
    const stubborn = sleeper(repo, ['sh', '-c', 'trap "" TERM; : > ready; exec sleep 60']);
    try {
      await waitFor(() => existsSync(join(repo, 'ready')));
      expect(await endLeftovers({ repoDir: repo, pgid: null, selfPid: process.pid }, { graceMs: 300 })).toEqual({ ok: true, ended: 1 });
      await stubborn.exited;
      expect(stubborn.signalCode).toBe('SIGKILL');
    } finally {
      await end(stubborn);
    }
  });

  test('never signals the process it is told is the runner', async () => {
    const { repo } = await folders();
    const self = sleeper(repo);
    try {
      expect(await endLeftovers({ repoDir: repo, pgid: self.pid, selfPid: self.pid })).toEqual({ ok: true, ended: 0 });
      expect(isProcessAlive(self.pid)).toBe(true);
    } finally {
      await end(self);
    }
  });
});

describe('endLeftovers with an injected listing', () => {
  const uid = process.getuid?.() ?? 0;
  const entry = (pid: number, ppid: number, cwd: string | null, over: Partial<ProcessEntry> = {}): ProcessEntry =>
    ({ pid, ppid, pgid: pid, uid, stat: 'S', cwd, ...over });

  test('signals neither pid 1, the runner, its parents, another user, a zombie nor a neighbour folder', async () => {
    const { repo } = await folders();
    const listing = [
      entry(1, 0, repo), entry(500, 1, repo), entry(600, 500, repo), entry(700, 1, repo, { uid: uid + 1 }),
      entry(800, 1, repo, { stat: 'Z' }), entry(900, 1, `${repo}-other`), entry(950, 1, null),
    ];
    const signals: [number, string][] = [];
    const result = await endLeftovers({ repoDir: repo, pgid: 1, selfPid: 600 }, { list: async () => listing, signal: (pid, name) => { signals.push([pid, name]); } });
    expect(result).toEqual({ ok: true, ended: 0 });
    expect(signals).toEqual([]);
  });

  test('a process that survives SIGKILL is still running', async () => {
    const { repo } = await folders();
    const signals: [number, string][] = [];
    const result = await endLeftovers({ repoDir: repo, pgid: null, selfPid: 600 }, {
      list: async () => [entry(900, 1, repo)], signal: (pid, name) => { signals.push([pid, name]); }, graceMs: 20, killWaitMs: 20,
    });
    expect(result).toEqual({ ok: false, reason: 'leftover processes: still running' });
    expect(signals).toEqual([[900, 'SIGTERM'], [900, 'SIGKILL']]);
  });

  test('a listing that fails is a failed check', async () => {
    const { repo } = await folders();
    const list = async (): Promise<ProcessEntry[]> => { throw new Error('no lsof'); };
    expect(await endLeftovers({ repoDir: repo, pgid: null, selfPid: process.pid }, { list })).toEqual({ ok: false, reason: 'leftover processes: check failed' });
  });

  test('a clone that cannot be resolved is a failed check', async () => {
    const { base } = await folders();
    expect(await endLeftovers({ repoDir: join(base, 'gone'), pgid: null, selfPid: process.pid }, { list: async () => [] }))
      .toEqual({ ok: false, reason: 'leftover processes: check failed' });
  });
});

describe('endLeftovers and a listing that misses', () => {
  const uid = process.getuid?.() ?? 0;

  test('one empty listing is not enough', async () => {
    const { repo } = await folders();
    const found: ProcessEntry = { pid: 900, ppid: 1, pgid: 900, uid, stat: 'S', cwd: repo };
    const answers: ProcessEntry[][] = [[], [found], [], []];
    const signals: number[] = [];
    let listed = 0;
    const list = async () => answers[listed++] ?? [];
    expect(await endLeftovers({ repoDir: repo, pgid: null, selfPid: 600 }, { list, signal: (pid) => { signals.push(pid); } })).toEqual({ ok: true, ended: 1 });
    expect(signals).toEqual([900]);
    expect(listed).toBe(4);
  });

  test('a command that its time limit ended has not answered', async () => {
    await expect(commandOutput(['sleep', '5'], {}, 50)).rejects.toThrow('timed out');
  });
});

describe('lineage (operator-leftovers US-003)', () => {
  const uid = process.getuid?.() ?? 0;
  const full = (pid: number, ppid: number): ProcessEntry => ({ pid, ppid, pgid: pid, uid, stat: 'S', cwd: null });

  test('AC-12: takes any entry with a pid and a ppid, and answers the same as for full rows', () => {
    const bare = [{ pid: 30, ppid: 20 }, { pid: 20, ppid: 1 }, { pid: 1, ppid: 0 }];
    expect([...lineage(bare, [30])].sort((a, b) => a - b)).toEqual([20, 30]);
    expect(lineage(bare, [30])).toEqual(lineage(bare.map((entry) => full(entry.pid, entry.ppid)), [30]));
  });

  test('AC-12: pid 1 stays out of the set, and a parent that is not listed ends the walk', () => {
    expect(lineage([{ pid: 1, ppid: 0 }], [1])).toEqual(new Set());
    expect([...lineage([{ pid: 30, ppid: 20 }], [30])].sort((a, b) => a - b)).toEqual([20, 30]);
  });
});

describe('canListProcesses', () => {
  test('true on a host that lists them', async () => {
    expect(await canListProcesses()).toBe(true);
  });

  test('false when the listing fails', async () => {
    expect(await canListProcesses(async () => { throw new Error('lsof: not found'); })).toBe(false);
  });
});

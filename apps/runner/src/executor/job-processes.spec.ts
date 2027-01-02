// apps/runner/src/executor/job-processes.spec.ts
import { describe, expect, test } from 'bun:test';
import { jobMarker } from './job-marker';
import { listMarkedProcesses, type MarkedProcess, type MarkedProcessDeps } from './job-processes';

const UID = 501;
const WS = '/ws';
const OTHER_WS = '/other-workspace';
/** The marker of a job of this workspace root, or of another one. */
const mark = (jobId: string, root: string = WS): string => jobMarker(root, jobId);

/** One process of a listing, as the fake `ps` prints it. */
interface Row {
  readonly pid: number;
  readonly ppid?: number;
  readonly uid?: number;
  readonly stat?: string;
  readonly comm?: string;
  /** The command text `ps` prints without the environment. */
  readonly command?: string;
  /** The environment `ps -E` appends to the command text. */
  readonly env?: string;
  /** The whole command column of the listing with the environment, when it is not command + environment. */
  readonly withEnv?: string;
}

const WIDTH = 8;
/** `ps -o` pads each column to a width; the listing reads what ps writes. */
const column = (value: string | number): string => String(value).padEnd(WIDTH);

const failure = (text: string, code = 1): { code: number; text: string } => ({ code, text });

/**
 * macOS: `ps` prints the columns it is asked for. The process table (`comm=`), the command text alone, and the
 * command text with the environment appended (`-E`) are the formats `listMarkedProcesses` reads.
 */
function darwinPs(rows: readonly Row[], fail?: Partial<Record<'table' | 'plain' | 'env', { code: number; text: string }>>) {
  const command = (row: Row): string => row.command ?? 'node agent.js';
  const full = (row: Row): string => row.withEnv ?? [command(row), row.env].filter((part) => part !== undefined && part !== '').join(' ');
  const cells = (row: Row): string => [column(row.pid), column(row.ppid ?? 1), column(row.uid ?? UID), column(row.stat ?? 'S'), column(row.comm ?? 'node')].join(' ');
  const answered = (failure: { code: number; text: string } | undefined, text: string): { code: number; text: string } => failure ?? { code: 0, text };
  return async (argv: readonly string[]): Promise<{ code: number; text: string }> => {
    const columns = argv.find((arg) => arg.startsWith('pid=')) ?? '';
    if (argv.includes('-E')) {
      // The text with the environment carries the columns it was asked for: `comm` too, when the listing names it.
      const row = (entry: Row): string => (columns.includes('comm=') ? `${cells(entry)} ${full(entry)}` : `${column(entry.pid)} ${full(entry)}`);
      return answered(fail?.env, rows.map(row).join('\n'));
    }
    if (columns.includes('command=')) return answered(fail?.plain, rows.map((row) => `${column(row.pid)} ${command(row)}`).join('\n'));
    return answered(fail?.table, rows.map(cells).join('\n'));
  };
}

/** Linux: one listing, the environment read from `/proc/<pid>/environ`. */
function linuxPs(rows: readonly Row[], fail?: { code: number; text: string }) {
  return async (): Promise<{ code: number; text: string }> => fail ?? {
    code: 0,
    text: rows.map((row) => [row.pid, row.ppid ?? 1, row.uid ?? UID, row.stat ?? 'S', row.comm ?? 'node'].join(' ')).join('\n'),
  };
}

/** A `/proc/<pid>/environ` of the given `NAME=VALUE` pairs, NUL-separated as the kernel writes it. */
const environ = (...pairs: readonly string[]): string => pairs.map((pair) => `${pair}\0`).join('');

const darwin: MarkedProcessDeps = { platform: 'darwin', uid: UID, selfPid: 900 };

describe('listMarkedProcesses on macOS (operator-leftovers US-003)', () => {
  test('every listing asks for UTF-8, so a marker under a root with an accent is found', async () => {
    const asked: Array<Record<string, string> | undefined> = [];
    const root = '/srv/josé/workspace';
    const ps = darwinPs([{ pid: 400, command: 'node agent.js', env: `PATH=/usr/bin:${mark('job-2', root)}` }]);
    const found = await listMarkedProcesses(root, { ...darwin, run: async (argv, env) => { asked.push(env); return ps(argv); } });
    expect(found).toEqual([{ pid: 400, jobIds: ['job-2'], program: 'node' }]);
    expect(asked).toHaveLength(4);
    for (const env of asked) expect(env).toEqual({ LC_ALL: 'en_US.UTF-8' });
  });

  test('AC-3: a process with the marker only in its command text is left out', async () => {
    const rows: Row[] = [
      { pid: 300, command: `ls ${mark('job-1')}` },
      { pid: 400, command: 'node agent.js', env: `PATH=/usr/bin:${mark('job-2')}` },
    ];
    const found = await listMarkedProcesses(WS, { ...darwin, run: darwinPs(rows) });
    expect(found).toEqual([{ pid: 400, jobIds: ['job-2'], program: 'node' }]);
  });

  test('a program name whose cut falls inside a character drops that character whole', async () => {
    const rows: Row[] = [{ pid: 400, comm: `${'a'.repeat(59)}\u{1F680}tail`, env: `PATH=/usr/bin:${mark('job-2')}` }];
    const found = await listMarkedProcesses(WS, { ...darwin, run: darwinPs(rows) });
    expect(found).toEqual([{ pid: 400, jobIds: ['job-2'], program: 'a'.repeat(59) }]);
  });

  test('AC-4: a listing with the environment that does not begin with the command text of the other is left out', async () => {
    const rows: Row[] = [
      { pid: 300, command: 'node other.js', withEnv: `node agent.js PATH=/usr/bin:${mark('job-1')}` },
      { pid: 400, command: 'node agent.js', env: `PATH=/usr/bin:${mark('job-1')}` },
    ];
    const found = await listMarkedProcesses(WS, { ...darwin, run: darwinPs(rows) });
    expect(found.map((process) => process.pid)).toEqual([400]);
  });

  test('AC-6: a marker under another workspace root marks no job of this runner', async () => {
    const rows: Row[] = [
      { pid: 300, env: `PATH=/usr/bin:${mark('job-1', OTHER_WS)}` },
      { pid: 400, env: `PATH=/usr/bin:${mark('job-4')}` },
    ];
    const found = await listMarkedProcesses(WS, { ...darwin, run: darwinPs(rows) });
    expect(found.map((process) => process.pid)).toEqual([400]);
    expect(found[0]?.jobIds).toEqual(['job-4']);
  });

  test('AC-7: the runner, every parent of it and pid 1 are left out, and a child of the runner is not', async () => {
    const env = `PATH=/usr/bin:${mark('job-1')}`;
    const rows: Row[] = [
      { pid: 1, ppid: 0, env },
      { pid: 500, ppid: 1, env },
      { pid: 600, ppid: 500, env },
      { pid: 700, ppid: 600, env },
      { pid: 800, ppid: 700, env },
    ];
    const found = await listMarkedProcesses(WS, { platform: 'darwin', uid: UID, selfPid: 700, run: darwinPs(rows) });
    expect(found.map((process) => process.pid)).toEqual([800]);
  });

  test('AC-8: a marked process of another user and a marked zombie are left out', async () => {
    const env = `PATH=/usr/bin:${mark('job-1')}`;
    const rows: Row[] = [
      { pid: 300, uid: UID + 1, env },
      { pid: 400, stat: 'Z+', env },
      { pid: 500, env },
    ];
    const found = await listMarkedProcesses(WS, { ...darwin, run: darwinPs(rows) });
    expect(found.map((process) => process.pid)).toEqual([500]);
  });

  test('AC-9: program is the base name of comm, without control characters and cut to 60 characters', async () => {
    const env = `PATH=/usr/bin:${mark('job-1')}`;
    const rows: Row[] = [
      { pid: 300, comm: '/opt/homebrew/bin/node', env },
      { pid: 400, comm: `/${'d'.repeat(70)}`, env },
      { pid: 500, comm: 'no\u0007de\u001b', env },
    ];
    const found = await listMarkedProcesses(WS, { ...darwin, run: darwinPs(rows) });
    expect(found.map((process) => process.program)).toEqual(['node', 'd'.repeat(60), 'node']);
  });

  test('AC-10: a ps that exits with an error rejects, and the error holds nothing that ps printed', async () => {
    const printed = "ps: illegal option -- E\nSECRET-TOKEN=sk-live-0123456789";
    const messages = async (fail: Partial<Record<'table' | 'plain' | 'env', { code: number; text: string }>>): Promise<string> => {
      const problem = await listMarkedProcesses(WS, { ...darwin, run: darwinPs([], fail) })
        .then(() => null, (error: unknown) => error as Error);
      expect(problem).toBeInstanceOf(Error);
      return problem?.message ?? '';
    };
    expect(await messages({ table: failure(printed) })).toBe('ps exited 1');
    expect(await messages({ env: failure(printed) })).toBe('ps exited 1');
    expect(await messages({ plain: failure(printed) })).toBe('ps exited 1');
  });

  test('AC-10: a ps that its time limit ended rejects the listing as well', async () => {
    const timedOut = async (): Promise<{ code: number; text: string }> => { throw new Error('ps timed out or was killed'); };
    const problem = await listMarkedProcesses(WS, { ...darwin, run: timedOut }).then(() => null, (error: unknown) => error as Error);
    expect(problem?.message).toBe('ps timed out or was killed');
  });

  test('AC-11: a process with the markers of two jobs answers both job ids, each once', async () => {
    const rows: Row[] = [
      { pid: 300, env: `PATH=${mark('job-a')}:/usr/bin:${mark('job-b')}:${mark('job-a')}` },
    ];
    const found = await listMarkedProcesses(WS, { ...darwin, run: darwinPs(rows) });
    expect(found).toEqual([{ pid: 300, jobIds: ['job-a', 'job-b'], program: 'node' }]);
  });

  test('a marker in a variable other than PATH marks the process too', async () => {
    const rows: Row[] = [
      { pid: 300, env: `HOME=/root SECRET=${mark('job-9')} LANG=en_US.UTF-8` },
      { pid: 400, env: 'HOME=/root PATH=/usr/bin:/bin' },
    ];
    const found = await listMarkedProcesses(WS, { ...darwin, run: darwinPs(rows) });
    expect(found).toEqual([{ pid: 300, jobIds: ['job-9'], program: 'node' }]);
  });

  test('a folder under .jobs that is no job segment marks nothing', async () => {
    const rows: Row[] = [
      { pid: 300, env: `PATH=/ws/.jobs/../koda-job:/ws/.jobs/bad id/koda-job:${mark('job-1')}` },
    ];
    const found = await listMarkedProcesses(WS, { ...darwin, run: darwinPs(rows) });
    expect(found.map((process) => process.jobIds)).toEqual([['job-1']]);
  });

  /**
   * Review B2: a row whose environment the listing cannot attribute is still a row of the process table. Dropping
   * it before building the chain of parents broke the chain, and a marked grandparent before the gap came through
   * as an unrelated process — which `stop` would then signal.
   */
  test('a parent whose command differs between the listings keeps the runner\'s ancestor chain whole', async () => {
    const env = `PATH=/usr/bin:${mark('job-1')}`;
    const rows: Row[] = [
      // The runner (52), then its parent (51) whose command text does not stand in the listing with the environment,
      // then the marked grandparent (50): the gap must not hide it.
      { pid: 50, ppid: 1, env },
      { pid: 51, ppid: 50, command: 'node parent.js', withEnv: 'node other.js PATH=/usr/bin' },
      { pid: 52, ppid: 51, command: 'node runner.js', withEnv: `node runner.js ${env}` },
      // The control: the same marked process further up, with the chain unbroken, is an unrelated process.
      { pid: 60, ppid: 1, env },
    ];
    const found = await listMarkedProcesses(WS, { platform: 'darwin', uid: UID, selfPid: 52, run: darwinPs(rows) });
    expect(found.map((process) => process.pid)).toEqual([60]);
  });

  /**
   * Review B2: `comm` may hold a space (`/My Tools/app`). The command column starts where the whole command text of
   * the other listing stands, so the row keeps its program name and its environment.
   */
  test('a comm that holds a space keeps its program name and its environment', async () => {
    const rows: Row[] = [
      { pid: 300, comm: '/My Tools/app', command: '/My Tools/app serve', env: `PATH=/usr/bin:${mark('job-1')}` },
    ];
    const found = await listMarkedProcesses(WS, { ...darwin, run: darwinPs(rows) });
    expect(found).toEqual([{ pid: 300, jobIds: ['job-1'], program: 'app' }]);
  });

  /**
   * Review B3: `ps -E` prints the environment as one block separated by spaces, and the marker holds the workspace
   * root. A root with a space in it therefore survives whole instead of being cut at the space.
   */
  test('a workspace root that holds a space keeps its markers on macOS', async () => {
    const root = '/Users/user/Build Jobs';
    const rows: Row[] = [
      { pid: 300, env: `HOME=/Users/user PATH=/usr/bin:/bin:${mark('job-space', root)} LANG=en_US.UTF-8` },
      { pid: 400, env: 'HOME=/Users/user PATH=/usr/bin:/bin' },
    ];
    const found = await listMarkedProcesses(root, { ...darwin, run: darwinPs(rows) });
    expect(found).toEqual([{ pid: 300, jobIds: ['job-space'], program: 'node' }]);
  });

  /**
   * Review B8: the boundary between the command text and the environment is the end of the command-only text of the
   * same pid, never a search through the row. An environment value that repeats the command text therefore cannot
   * move that boundary, and `program` is `comm`'s base name — here `node`, not the row's text
   * (`node node PASSWORD=example`), which carries a value of the environment.
   */
  test('an environment value that repeats the command text keeps the program name of comm', async () => {
    const rows: Row[] = [
      { pid: 300, comm: 'node', command: 'node', env: `PASSWORD=example node PATH=/usr/bin:${mark('job-1')}` },
    ];
    const found = await listMarkedProcesses(WS, { ...darwin, run: darwinPs(rows) });
    expect(found).toEqual([{ pid: 300, jobIds: ['job-1'], program: 'node' }]);
  });

  /**
   * Review B8: the rest of the finding's first half. The command text caught by the plain listing is `node`, and the
   * listing with the environment shows that process with arguments, one of them the marker: what follows the command
   * text is an argument list and no environment block, so the row proves nothing and is left out. Searching the row
   * for the command text landed on the argument `node` and handed the marker over as an environment.
   */
  test('the rest of a command text that is arguments and not an environment proves nothing', async () => {
    const rows: Row[] = [
      { pid: 300, comm: 'node', command: 'node', withEnv: `node agent.js node ${mark('job-1')}` },
      { pid: 400, comm: 'node', command: 'node agent.js', env: `PATH=/usr/bin:${mark('job-2')}` },
    ];
    const found = await listMarkedProcesses(WS, { ...darwin, run: darwinPs(rows) });
    expect(found).toEqual([{ pid: 400, jobIds: ['job-2'], program: 'node' }]);
  });

  /**
   * Review B8: a command that repeats its own text among its arguments is still no proof of an environment: the
   * command text is the whole listing without `-E`, so everything after it is what `ps -E` appended.
   */
  test('a command that repeats its own text in its arguments keeps the marker there', async () => {
    const rows: Row[] = [
      { pid: 300, comm: 'node', command: `node agent.js node agent.js ${mark('job-1')}` },
      { pid: 400, comm: 'node', command: 'node agent.js', env: `PATH=/usr/bin:${mark('job-2')}` },
    ];
    const found = await listMarkedProcesses(WS, { ...darwin, run: darwinPs(rows) });
    expect(found).toEqual([{ pid: 400, jobIds: ['job-2'], program: 'node' }]);
  });

  test('an assignment without a separator after the command is not an environment', async () => {
    const run = darwinPs([{ pid: 300, command: 'node', withEnv: `nodeX=${mark('job-1')} PATH=/bin` }]);
    expect(await listMarkedProcesses(WS, { ...darwin, run })).toEqual([]);
  });

  test('an assignment argument added during the listing cannot mark a process', async () => {
    const stable = { pid: 400, command: 'node', env: `X=${mark('job-2')} PATH=/bin` };
    const before = darwinPs([{ pid: 300, command: 'node' }, stable]);
    const after = darwinPs([{ pid: 300, command: `node X=${mark('job-1')}`, env: 'PATH=/bin' }, stable]);
    let changed = false;
    const run = (argv: readonly string[]) => {
      if (argv.includes('-E')) changed = true;
      return (changed ? after : before)(argv);
    };
    expect(await listMarkedProcesses(WS, { ...darwin, run })).toEqual([{ pid: 400, jobIds: ['job-2'], program: 'node' }]);
  });

  /** Review B8: a program whose `ps -E` shows no environment at all is still attributed, and holds still no marker. */
  test('a row with no environment at all holds no marker', async () => {
    const rows: Row[] = [
      { pid: 300, comm: '/bin/bash', command: '/bin/bash -c sleep 1' },
      { pid: 400, comm: 'node', env: `PATH=/usr/bin:${mark('job-1')}` },
    ];
    const found = await listMarkedProcesses(WS, { ...darwin, run: darwinPs(rows) });
    expect(found).toEqual([{ pid: 400, jobIds: ['job-1'], program: 'node' }]);
  });
});

describe('listMarkedProcesses on Linux (operator-leftovers US-003)', () => {
  const linux: MarkedProcessDeps = { platform: 'linux', uid: UID, selfPid: 900 };

  test('AC-5: the other processes are answered when the environ of one cannot be read', async () => {
    const rows: Row[] = [{ pid: 300 }, { pid: 400 }, { pid: 500 }];
    const environs = new Map<number, string>([
      [300, environ(`PATH=/usr/bin:${mark('job-1')}`, 'HOME=/root')],
      [500, environ('HOME=/root', `PATH=${mark('job-2')}`)],
    ]);
    const read: number[] = [];
    const readEnviron = async (pid: number): Promise<string | null> => {
      read.push(pid);
      return environs.get(pid) ?? null;
    };
    const found = await listMarkedProcesses(WS, { ...linux, run: linuxPs(rows), readEnviron });
    expect(found).toEqual<MarkedProcess[]>([
      { pid: 300, jobIds: ['job-1'], program: 'node' },
      { pid: 500, jobIds: ['job-2'], program: 'node' },
    ]);
    expect(read).toEqual([300, 400, 500]);
  });

  test('an environ with no marker of this workspace root is left out', async () => {
    const rows: Row[] = [{ pid: 300 }, { pid: 400 }];
    const environs = new Map<number, string>([
      [300, environ(`PATH=/usr/bin:${mark('job-1', OTHER_WS)}`)],
      [400, environ('HOME=/root', 'PATH=/usr/bin:/bin')],
    ]);
    const found = await listMarkedProcesses(WS, { ...linux, run: linuxPs(rows), readEnviron: async (pid) => environs.get(pid) ?? null });
    expect(found).toEqual([]);
  });

  test('the runner and its parents are left out on Linux too', async () => {
    const env = environ(`PATH=/usr/bin:${mark('job-1')}`);
    const rows: Row[] = [{ pid: 1, ppid: 0 }, { pid: 500, ppid: 1 }, { pid: 700, ppid: 500 }, { pid: 800, ppid: 1 }];
    const found = await listMarkedProcesses(WS, { ...linux, selfPid: 700, run: linuxPs(rows), readEnviron: async () => env });
    expect(found.map((process) => process.pid)).toEqual([800]);
  });

  test('AC-10: a ps that exits with an error rejects, and the error holds nothing that ps printed', async () => {
    const printed = 'ps: unknown user SECRET-TOKEN=sk-live-0123456789';
    const problem = await listMarkedProcesses(WS, { ...linux, run: linuxPs([], failure(printed, 2)), readEnviron: async () => null })
      .then(() => null, (error: unknown) => error as Error);
    expect(problem).toBeInstanceOf(Error);
    expect(problem?.message).toBe('ps exited 2');
  });
});

import { readdir, readlink, realpath, stat } from 'node:fs/promises';
import { sep } from 'node:path';
import { systemSleep } from '../../time';

export interface ProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly uid: number;
  readonly stat: string;
  /** Null when the working directory cannot be read. */
  readonly cwd: string | null;
}

export type LeftoverOutcome =
  | { ok: true; ended: number }
  | { ok: false; reason: 'leftover processes: check failed' | 'leftover processes: still running' };

export interface LeftoverDeps {
  readonly list?: () => Promise<ProcessEntry[]>;
  readonly signal?: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void;
  readonly graceMs?: number;
  readonly killWaitMs?: number;
}

export const LEFTOVER_GRACE_MS = 5_000;
const KILL_WAIT_MS = 2_000;
const POLL_MS = 100;

/** Throws when the command was ended by its time limit: what it printed by then is not a listing. */
export async function commandOutput(argv: readonly string[], env: Record<string, string>, timeoutMs = 30_000): Promise<{ code: number; text: string }> {
  const proc = Bun.spawn([...argv], { cwd: '/', env: { ...process.env, ...env }, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: timeoutMs, killSignal: 'SIGKILL' });
  const text = await new Response(proc.stdout).text();
  const code = await proc.exited;
  if (proc.signalCode !== null) throw new Error(`${argv[0]} timed out or was killed`);
  return { code, text };
}

/** `/proc/<pid>/cwd`; a process that ended, or one that hides it, has none. */
async function procCwds(): Promise<Map<number, string>> {
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const uid = process.getuid?.();
  const found = await Promise.all(pids.map(async (name): Promise<[number, string] | null> => {
    try {
      if ((await stat(`/proc/${name}`)).uid !== uid) return null;
      return [Number(name), (await readlink(`/proc/${name}/cwd`)).replace(/ \(deleted\)$/, '')];
    } catch {
      return null;
    }
  }));
  return new Map(found.filter((entry) => entry !== null));
}

/** macOS has no `/proc`. lsof escapes every non-ASCII byte unless the character type is UTF-8. */
async function lsofCwds(): Promise<Map<number, string>> {
  const { text } = await commandOutput(['lsof', '-a', '-u', String(process.getuid?.()), '-d', 'cwd', '-Fpn'], { LC_ALL: '', LC_CTYPE: 'UTF-8' });
  const cwds = new Map<number, string>();
  let pid = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n')) cwds.set(pid, line.slice(1));
  }
  return cwds;
}

async function listProcesses(): Promise<ProcessEntry[]> {
  const cwds = await (process.platform === 'linux' ? procCwds() : lsofCwds());
  // lsof exits 1 for a warning too, so the proof of a listing is that it holds this process.
  if (!cwds.has(process.pid)) throw new Error('working directories not listed');
  const ps = await commandOutput(['ps', '-A', '-o', 'pid=,ppid=,pgid=,uid=,stat='], { LC_ALL: 'C' });
  if (ps.code !== 0) throw new Error(`ps exited ${ps.code}`);
  return ps.text.split('\n').filter((line) => line.trim() !== '').map((line) => {
    const [pid, ppid, pgid, uid, state] = line.trim().split(/\s+/);
    return { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), uid: Number(uid), stat: state ?? '', cwd: cwds.get(Number(pid)) ?? null };
  });
}

/** False on a host where a phase could not end what it left: the listing needs `ps`, and `lsof` or `/proc`. */
export async function canListProcesses(list: () => Promise<unknown> = listProcesses): Promise<boolean> {
  return list().then(() => true, () => false);
}

/**
 * The runner and every parent of it. operator-leftovers US-003: exported, and it takes any entry with a `pid` and a
 * `ppid`, so the marked processes of a job can be spared the same way from a listing that reads no working directory.
 */
export function lineage(entries: readonly Pick<ProcessEntry, 'pid' | 'ppid'>[], pids: readonly number[]): Set<number> {
  const parents = new Map(entries.map((entry) => [entry.pid, entry.ppid]));
  const held = new Set<number>();
  for (const start of pids) {
    for (let pid: number | undefined = start; pid !== undefined && pid > 1 && !held.has(pid); pid = parents.get(pid)) held.add(pid);
  }
  return held;
}

interface Target {
  readonly repoDir: string;
  readonly pgid: number | null;
  readonly selfPid: number;
}

function leftovers(entries: readonly ProcessEntry[], { repoDir, pgid, selfPid }: Target): number[] {
  const spared = lineage(entries, [selfPid, process.pid]);
  const uid = process.getuid?.();
  return entries.filter((entry) => {
    if (entry.pid <= 1 || entry.uid !== uid || entry.stat.startsWith('Z') || spared.has(entry.pid)) return false;
    const inGroup = pgid !== null && pgid > 1 && entry.pgid === pgid;
    return inGroup || entry.cwd === repoDir || entry.cwd?.startsWith(`${repoDir}${sep}`) === true;
  }).map((entry) => entry.pid);
}

function signalPid(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  try {
    process.kill(pid, signal);
  } catch {
    // gone already, or not ours to signal: the next listing tells which
  }
}

/**
 * Missions design §4 step 4: ends every process of the runner's user that is in the job's process group or works inside
 * the clone, SIGTERM first and SIGKILL after the grace time.
 */
export async function endLeftovers(input: { repoDir: string; pgid: number | null; selfPid: number }, deps: LeftoverDeps = {}): Promise<LeftoverOutcome> {
  const { list = listProcesses, signal = signalPid, graceMs = LEFTOVER_GRACE_MS, killWaitMs = KILL_WAIT_MS } = deps;
  const ended = new Set<number>();
  try {
    const target = { ...input, repoDir: await realpath(input.repoDir) };
    for (const [name, waitMs] of [['SIGTERM', graceMs], ['SIGKILL', killWaitMs]] as const) {
      const sent = new Set<number>();
      const deadline = Date.now() + waitMs;
      // One empty listing can miss a process that was between fork and exec, so it takes two.
      for (let empty = 0; ;) {
        const found = leftovers(await list(), target);
        empty = found.length === 0 ? empty + 1 : 0;
        if (empty === 2) return { ok: true, ended: ended.size };
        for (const pid of found.filter((candidate) => !sent.has(candidate))) {
          signal(pid, name);
          sent.add(pid);
          ended.add(pid);
        }
        if (found.length > 0 && Date.now() >= deadline) break;
        await systemSleep(POLL_MS);
      }
    }
    return { ok: false, reason: 'leftover processes: still running' };
  } catch {
    return { ok: false, reason: 'leftover processes: check failed' };
  }
}

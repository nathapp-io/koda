// apps/runner/src/executor/job-processes.ts
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { inheritedJobIds, jobIdsInText } from './job-marker';
import { commandOutput, lineage } from './phase-job/leftover-processes';

/**
 * operator-leftovers US-003: a process of this runner's user whose environment proves it belongs to a job of this
 * workspace root. A nax start carries the marker of its job as the last entry of its PATH (US-002), so every process
 * it starts inherits that entry. Only the id of the job, the pid and the program leave this module: the arguments and
 * the environment of a process can hold secrets and are never logged, stored, reported or put into an error.
 */
export interface MarkedProcess {
  readonly pid: number;
  readonly jobIds: readonly string[];
  readonly program: string;
}

export interface MarkedProcessDeps {
  /** Unset reads this host's platform. Windows is out of this feature's scope. */
  readonly platform?: NodeJS.Platform;
  /** The command runner of `leftover-processes.ts`; unset runs it. */
  readonly run?: typeof commandOutput;
  /** `/proc/<pid>/environ` on Linux; null when the file cannot be read. Unset reads it. */
  readonly readEnviron?: (pid: number) => Promise<string | null>;
  /** Who the runner is: it and every parent of it are left out. Unset reads this process. */
  readonly selfPid?: number;
  /** Whose processes count. Unset reads this process's user. */
  readonly uid?: number;
}

const MAX_PROGRAM = 60;
const PS_ENV: Record<string, string> = { LC_ALL: 'C' };
/**
 * macOS: in the C locale ps writes every non-ASCII byte as an escape, and a marker under such a root is never found.
 * `LC_ALL`, because one inherited `LC_*` that names a locale this Mac does not have puts ps back in the C locale.
 */
const DARWIN_PS_ENV: Record<string, string> = { LC_ALL: 'en_US.UTF-8' };
/** One process of a listing, before its environment is read. */
interface Candidate {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly stat: string;
  readonly comm: string;
  /** The environment the listing itself holds (macOS); null when it is read afterwards (Linux). */
  readonly env: string | null;
  /**
   * False when this listing does not prove the row's environment: macOS derives it from the command text of the
   * listing without `-E` (review B8), and a row whose text with the environment does not begin with that command
   * text, or whose remainder is no environment block, holds something else. Such a row is still a process of the
   * system — the chain of parents of the runner is built from every row that parsed.
   */
  readonly attributable: boolean;
}

/** Nothing of what a command printed goes into an error: ps prints the arguments and the environment it lists. */
const psFailed = (code: number): Error => new Error(`ps exited ${code}`);

/** `/proc/<pid>/environ`, or null: a process of another user, one that ended, or one whose file is unreadable. */
async function readProcEnviron(pid: number): Promise<string | null> {
  try {
    return await readFile(`/proc/${pid}/environ`, 'utf8');
  } catch {
    return null;
  }
}

/**
 * The base name of `comm` as ps prints it, without control characters and cut to 60 characters. A character
 * the cut would split is dropped whole: the API refuses a report that holds half of one.
 */
function programOf(comm: string): string {
  const printable = [...comm].filter((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code >= 0x20 && (code < 0x7f || code > 0x9f);
  }).join('');
  return basename(printable).slice(0, MAX_PROGRAM).replace(/[\uD800-\uDBFF]$/, '');
}

/**
 * `pid=,ppid=,uid=,stat=,comm=,<rest>` as `ps -o` writes it: the columns it pads, then the text of the last one.
 * `comm` is the executable path on macOS and the task name on Linux; macOS truncates it, Linux does not.
 */
function fieldsOf(line: string): { pid: number; ppid: number; uid: number; stat: string; rest: string } | null {
  const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
  if (match === null) return null;
  return { pid: Number(match[1]), ppid: Number(match[2]), uid: Number(match[3]), stat: match[4] ?? '', rest: match[5] ?? '' };
}

/** Linux: `ps` lists every process, and `/proc/<pid>/environ` gives the environment of each of ours. */
async function linuxListing(run: typeof commandOutput): Promise<Candidate[]> {
  const ps = await run(['ps', '-A', '-ww', '-o', 'pid=,ppid=,uid=,stat=,comm='], PS_ENV);
  if (ps.code !== 0) throw psFailed(ps.code);
  const candidates: Candidate[] = [];
  for (const line of ps.text.split('\n')) {
    const fields = fieldsOf(line);
    if (fields !== null) candidates.push({ ...fields, comm: fields.rest.trim(), env: null, attributable: true });
  }
  return candidates;
}

/** One `pid` and the single column that follows it, by pid: a `ps -o pid=,command=` listing without its padding. */
function tailsByPid(text: string): Map<number, string> {
  const rows = new Map<number, string>();
  for (const line of text.split('\n')) {
    const row = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (row !== null) rows.set(Number(row[1]), row[2] ?? '');
  }
  return rows;
}

/**
 * A new argument can itself be `NAME=VALUE`. Require the same command for this pid on both sides of `ps -E`,
 * then accept only a separated environment block at that exact boundary, never a match inside the arguments.
 */
function environmentOf(before: string | undefined, withEnv: string | undefined, after: string | undefined): string | null {
  if (!before || before !== after || !withEnv?.startsWith(before)) return null;
  const env = withEnv.slice(before.length);
  // System programs may have no visible environment, with or without a trailing separator.
  return env.trim() === '' || /^\s+[A-Za-z_][A-Za-z0-9_]*=/.test(env) ? env : null;
}

async function darwinCommands(run: typeof commandOutput): Promise<Map<number, string>> {
  const plain = await run(['ps', '-A', '-ww', '-o', 'pid=,command='], DARWIN_PS_ENV);
  if (plain.code !== 0) throw psFailed(plain.code);
  return tailsByPid(plain.text);
}

/** Keep `comm` in its own listing so the reported program never comes from arguments or the environment. */
async function darwinListing(run: typeof commandOutput): Promise<Candidate[]> {
  const table = await run(['ps', '-A', '-ww', '-o', 'pid=,ppid=,uid=,stat=,comm='], DARWIN_PS_ENV);
  if (table.code !== 0) throw psFailed(table.code);
  const before = await darwinCommands(run);
  const withEnv = await run(['ps', '-A', '-E', '-ww', '-o', 'pid=,command='], DARWIN_PS_ENV);
  if (withEnv.code !== 0) throw psFailed(withEnv.code);
  const after = await darwinCommands(run);
  const environments = tailsByPid(withEnv.text);
  const candidates: Candidate[] = [];
  for (const line of table.text.split('\n')) {
    const fields = fieldsOf(line);
    if (fields === null) continue;
    const env = environmentOf(before.get(fields.pid), environments.get(fields.pid), after.get(fields.pid));
    // A row that proves no environment is still a row of the process table: the chain of parents needs it (B2).
    candidates.push({ ...fields, comm: fields.rest.trim(), env, attributable: env !== null });
  }
  return candidates;
}

/**
 * The `NAME=VALUE` pairs of `/proc/<pid>/environ`, each value on its own: the kernel separates them by NUL, so a
 * value keeps every character it holds. The macOS listing is read whole instead: it separates its variables by
 * spaces, so a value with a space in it cannot be told from two values (`jobIdsInText`).
 */
function envValues(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  text.split('\0').forEach((pair, at) => {
    if (pair === '') return;
    const equals = pair.indexOf('=');
    values[`v${at}`] = equals > 0 ? pair.slice(equals + 1) : pair;
  });
  return values;
}

/**
 * Every process of the runner's own user whose environment holds a marker under this workspace root, with the ids of
 * the jobs that marker names (each job once: a process can carry several when one job started another).
 *
 * Left out: pids up to 1, zombies, the runner and every parent of it (the rule of `leftovers` in
 * `leftover-processes.ts`), and every process whose environment this host does not show. Rejects when `ps` fails or
 * is ended by its time limit.
 */
export async function listMarkedProcesses(workspaceRoot: string, deps: MarkedProcessDeps = {}): Promise<MarkedProcess[]> {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? commandOutput;
  const readEnviron = deps.readEnviron ?? readProcEnviron;
  const selfPid = deps.selfPid ?? process.pid;
  const uid = deps.uid ?? process.getuid?.();
  // Only Linux and macOS are listed; a Windows runner is out of this feature's scope.
  const linux = platform === 'linux';
  const candidates = await (linux ? linuxListing : darwinListing)(run);
  // Review B2: the chain of parents is built from every row the listing parsed, also from a row whose environment
  // this listing cannot attribute. Dropping such a row here would break the chain and let a marked grandparent
  // through as an unrelated process — the runner would then signal its own ancestor.
  const spared = lineage(candidates, [selfPid, process.pid]);
  const markedProcesses: MarkedProcess[] = [];
  for (const candidate of candidates) {
    if (!candidate.attributable) continue;
    if (candidate.pid <= 1 || candidate.uid !== uid || candidate.stat.startsWith('Z') || spared.has(candidate.pid)) continue;
    const text = candidate.env ?? await readEnviron(candidate.pid);
    if (text === null) continue;
    // macOS prints the environment as one block without quoting a space inside a value, and the marker holds the
    // workspace root, which may hold a space: the marker is looked for whole instead of splitting the text (B3).
    const jobIds = [...(linux ? inheritedJobIds(envValues(text), workspaceRoot) : jobIdsInText(text, workspaceRoot))].sort();
    if (jobIds.length === 0) continue;
    markedProcesses.push({ pid: candidate.pid, jobIds, program: programOf(candidate.comm) });
  }
  return markedProcesses;
}

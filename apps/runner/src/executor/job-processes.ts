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

/** The base name of `comm` as ps prints it, without control characters and cut to 60 characters. */
function programOf(comm: string): string {
  const printable = [...comm].filter((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code >= 0x20 && (code < 0x7f || code > 0x9f);
  }).join('');
  return basename(printable).slice(0, MAX_PROGRAM);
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

/** The first `NAME=VALUE` entry of an environment block: an environment starts with one, arguments do not. */
const ENVIRONMENT_START = /^\s*[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Review B8: the environment of a row of `ps -E` is what follows the command text of the same pid, and where that
 * text ends is fixed by the listing without `-E` alone — the command column is never searched for inside the row,
 * because an argument or a value repeated from the command text would move that boundary and hand the arguments (a
 * marker among them) over as an environment.
 *
 * Two things are required of a row to prove an environment: the text with the environment must begin with the
 * command text, and what follows it must be an environment block, which `ps -E` writes as `NAME=VALUE` entries
 * separated by spaces. A row whose text does not begin with the command text holds something else (a command that
 * changed between the two listings, a pid that was reused), and a remainder that is not an environment block is the
 * rest of a different argument list: neither proves anything, and the process is left out of the listing.
 */
function environmentOf(command: string | undefined, withEnv: string): { env: string; attributable: boolean } {
  const text = command?.trimEnd() ?? '';
  if (text === '' || !withEnv.startsWith(text)) return { env: '', attributable: false };
  const env = withEnv.slice(text.length);
  // A row with no environment at all (`ps -E` hides it for programs of the system) may still carry the separator.
  if (env.trim() !== '' && !ENVIRONMENT_START.test(env)) return { env: '', attributable: false };
  return { env, attributable: true };
}

/**
 * macOS: three unlimited-width listings. The first is the process table itself (`pid`, `ppid`, `uid`, `stat` and
 * `comm`), the second the command text, and the third the same command text with the environment appended by `-E`.
 * `comm` therefore comes from a listing that holds no arguments and no environment, `program` is never read out of
 * text that can hold either, and the environment starts where the command-only text of the same pid ends.
 */
async function darwinListing(run: typeof commandOutput): Promise<Candidate[]> {
  const table = await run(['ps', '-A', '-ww', '-o', 'pid=,ppid=,uid=,stat=,comm='], PS_ENV);
  if (table.code !== 0) throw psFailed(table.code);
  const plain = await run(['ps', '-A', '-ww', '-o', 'pid=,command='], PS_ENV);
  if (plain.code !== 0) throw psFailed(plain.code);
  const withEnv = await run(['ps', '-A', '-E', '-ww', '-o', 'pid=,command='], PS_ENV);
  if (withEnv.code !== 0) throw psFailed(withEnv.code);
  const commands = tailsByPid(plain.text);
  const environments = tailsByPid(withEnv.text);
  const candidates: Candidate[] = [];
  for (const line of table.text.split('\n')) {
    const fields = fieldsOf(line);
    if (fields === null) continue;
    const { env, attributable } = environmentOf(commands.get(fields.pid), environments.get(fields.pid) ?? '');
    // A row that proves no environment is still a row of the process table: the chain of parents needs it (B2).
    candidates.push({ ...fields, comm: fields.rest.trim(), env: attributable ? env : null, attributable });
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

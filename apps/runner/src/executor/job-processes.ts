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
   * False when this listing does not prove the row's environment: macOS takes it from the command text of the
   * other listing, and a row whose text does not stand where it should holds something else. Such a row is still
   * a process of the system — the chain of parents of the runner is built from every row that parsed.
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

/**
 * Where the command text of the other listing stands in a row of the listing with `-E`. `comm` is padded by `ps`
 * and holds no separator `ps` adds, so the command column starts where the whole text stands: at the start of the
 * row or after padding, and ending at the end of the row or before the environment. Reading it this way keeps the
 * row of a program whose `comm` holds a space, as `/My Tools/app` does. -1 when the text stands nowhere whole.
 */
function commandAt(rest: string, text: string): number {
  for (let at = rest.lastIndexOf(text); at >= 0; at = at === 0 ? -1 : rest.lastIndexOf(text, at - 1)) {
    const before = at === 0 ? undefined : rest[at - 1];
    if (before !== undefined && !/\s/.test(before)) continue;
    const after = rest[at + text.length];
    if (after === undefined || /\s/.test(after)) return at;
  }
  return -1;
}

/**
 * macOS: `ps -E` appends the environment to the command text of the same pid, and the listing without `-E` gives that
 * command text alone. The environment is what follows it; a line that does not begin with the command text of the
 * other listing holds something else, and its environment is not attributed (the row itself is kept: lineage needs
 * it). A marker that stands only in the arguments of a command (`ls <marker>`) is therefore never taken for one of
 * ours.
 */
async function darwinListing(run: typeof commandOutput): Promise<Candidate[]> {
  const withEnv = await run(['ps', '-A', '-E', '-ww', '-o', 'pid=,ppid=,uid=,stat=,comm=,command='], PS_ENV);
  if (withEnv.code !== 0) throw psFailed(withEnv.code);
  const plain = await run(['ps', '-A', '-ww', '-o', 'pid=,command='], PS_ENV);
  if (plain.code !== 0) throw psFailed(plain.code);
  const commands = new Map<number, string>();
  for (const line of plain.text.split('\n')) {
    const row = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (row !== null) commands.set(Number(row[1]), row[2] ?? '');
  }
  const candidates: Candidate[] = [];
  for (const line of withEnv.text.split('\n')) {
    const fields = fieldsOf(line);
    if (fields === null) continue;
    const text = commands.get(fields.pid);
    const at = text !== undefined && text !== '' ? commandAt(fields.rest, text) : -1;
    if (text === undefined || at < 0) {
      // The row is no proof of any environment: it is kept for the chain of parents, and that is all.
      const parts = /^(\S+)\s+(.*)$/.exec(fields.rest);
      candidates.push({ ...fields, comm: parts?.[1] ?? fields.rest.trim(), env: null, attributable: false });
      continue;
    }
    candidates.push({
      ...fields,
      comm: fields.rest.slice(0, at).trim(),
      env: fields.rest.slice(at + text.length),
      attributable: true,
    });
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

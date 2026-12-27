import { mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import { CANCELLED_REASON } from '../../credentials/broker';
import type { Git } from '../git';
import type { SpawnHandle } from '../job-executor';
import type { SpawnNaxOptions } from '../nax-process';
import { GATES_EXIT_FILE, GATES_STDERR_FILE, GATES_STDOUT_FILE, gateArgv, type GateExit } from './gates';
import { GIT_SETTINGS_CHANGED, gitSettingsUnchanged } from './git-settings';
import { readPhaseState, writePhaseState } from './phase-state';
import { NO_REPLACE, protectedDiff, protectedPathViolations, untrackedProtected } from './protected-paths';

export const VIOLATIONS_FILE = 'phase-violations.json';
const STARTED_FILE = 'gates-started';
/** What the gate step leaves in a job directory; a new attempt starts without any of it. */
export const GATE_STEP_FILES = [GATES_STDOUT_FILE, GATES_STDERR_FILE, GATES_EXIT_FILE, STARTED_FILE, VIOLATIONS_FILE] as const;

export type GateStepStart = { kind: 'started'; handle: SpawnHandle } | { kind: 'violations'; paths: string[]; diff: string };

export interface GateStepInput {
  readonly git: Git;
  readonly repoDir: string;
  readonly jobDir: string;
  readonly assign: AssignPayload;
  readonly naxCommand: readonly string[];
  readonly env: Record<string, string | undefined>;
  readonly spawn: (argv: readonly string[], options: SpawnNaxOptions) => SpawnHandle;
  readonly nowMs: () => number;
  readonly isCancelled?: () => boolean;
}

type Identity = GateStepInput['assign']['gitIdentity'];
// GIT_AUTHOR_*/GIT_COMMITTER_* env outrank `-c user.*`, so the job identity goes in as env (D69).
const identityEnv = ({ name, email }: Identity) => ({ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email });

/**
 * The commit the gates judge and Task 5 pushes: what the disk holds, staged in a fresh index so that no flag of the
 * real one (assume-unchanged, skip-worktree) counts, with a merge the agent left open concluded. The real index is
 * then built again from that commit.
 */
async function commitFinalTree({ git, repoDir, assign }: GateStepInput, message: string): Promise<string> {
  const options = { cwd: repoDir, env: NO_REPLACE };
  const read = async (...args: string[]): Promise<string> => (await git.ok(args, options)).trim();
  const scratch = await mkdtemp(join(tmpdir(), 'koda-final-tree-'));
  let tree: string;
  try {
    const own = { cwd: repoDir, env: { ...NO_REPLACE, GIT_INDEX_FILE: join(scratch, 'index') } };
    await git.ok(['read-tree', 'HEAD'], own);
    await git.ok(['add', '-A'], own);
    tree = (await git.ok(['write-tree'], own)).trim();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const head = await read('rev-parse', 'HEAD');
  const merge = await git.run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], options);
  const merging = merge.code === 0 ? ['-p', merge.stdout.trim()] : [];
  if (merging.length > 0 || tree !== await read('rev-parse', 'HEAD^{tree}')) {
    const commit = (await git.ok(['commit-tree', tree, '-p', head, ...merging, '-m', message], {
      cwd: repoDir, env: { ...NO_REPLACE, ...identityEnv(assign.gitIdentity) },
    })).trim();
    await git.ok(['update-ref', 'HEAD', commit, head], options);
  }
  await rm(join(repoDir, '.git', 'index'), { force: true });
  await git.ok(['reset', '-q'], options);
  return read('rev-parse', 'HEAD');
}

/**
 * Missions design §4 steps 5-6, once the agent and its processes have ended: commit, the protected paths, and the
 * gates. On a violation no gate starts.
 */
export async function startGateStep(input: GateStepInput): Promise<GateStepStart> {
  const { git, repoDir, jobDir, assign } = input;
  const state = await readPhaseState(jobDir);
  const phase = assign.phase;
  if (state === null || phase === undefined) throw new Error('phase state not readable');
  // Before any git call: the settings decide what git runs and where it reads.
  if (!await gitSettingsUnchanged(repoDir, state)) throw new PhaseStepError(GIT_SETTINGS_CHANGED);
  const gatedSha = await commitFinalTree(input, `chore: mission ${phase.missionName} phase ${phase.number}, left uncommitted by the agent`);
  await writePhaseState(jobDir, { ...state, gatedSha });
  const { startSha, defaultSha } = state;
  const patterns = phase.protectedPaths;
  const committed = await protectedPathViolations({ git, repoDir, startSha, defaultSha, gatedSha, patterns });
  const paths = [...new Set([...committed, ...await untrackedProtected({ git, repoDir, patterns })])].sort();
  if (paths.length > 0) {
    const diff = await protectedDiff({ git, repoDir, startSha, gatedSha, paths });
    const path = join(jobDir, VIOLATIONS_FILE);
    await writeFile(`${path}.tmp`, JSON.stringify({ paths, diff }), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
    return { kind: 'violations', paths, diff };
  }
  if (input.isCancelled?.() === true) throw new Error(CANCELLED_REASON);
  await writeFile(join(jobDir, STARTED_FILE), String(input.nowMs()), { mode: 0o600 });
  const handle = input.spawn(gateArgv(input.naxCommand, repoDir), {
    cwd: repoDir, stdoutPath: join(jobDir, GATES_STDOUT_FILE), stderrPath: join(jobDir, GATES_STDERR_FILE), env: input.env,
  });
  return { kind: 'started', handle };
}

export function hasGateStep(jobDir: string): Promise<boolean> {
  return stat(join(jobDir, GATES_STDOUT_FILE)).then(() => true, () => false);
}

export async function gateStartedAt(jobDir: string): Promise<number | null> {
  const text = await readFile(join(jobDir, STARTED_FILE), 'utf8').catch(() => '');
  return text === '' || !Number.isFinite(Number(text)) ? null : Number(text);
}

/** Written once: a daemon that adopted the process saw no exit code and must not replace one that was seen. */
export async function recordGateExit(jobDir: string, exit: GateExit): Promise<void> {
  try {
    await writeFile(join(jobDir, GATES_EXIT_FILE), JSON.stringify(exit), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/** A failure whose message is the job's reason as it stands. */
export class PhaseStepError extends Error {}

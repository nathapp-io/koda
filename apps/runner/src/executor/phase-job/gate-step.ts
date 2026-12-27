import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import { CANCELLED_REASON } from '../../credentials/broker';
import type { Git } from '../git';
import type { SpawnHandle } from '../job-executor';
import type { SpawnNaxOptions } from '../nax-process';
import { GATES_EXIT_FILE, GATES_STDERR_FILE, GATES_STDOUT_FILE, gateArgv, type GateExit } from './gates';
import { workTreeTree, type RawHashes } from './final-tree';
import { contentViolations } from './protected-content';
import type { JudgedCommits } from './phase-push';
import { GIT_SETTINGS_CHANGED, gitSettingsUnchanged, textOf } from './git-settings';
import { copyExcludes, giveToClone, mirrorEnv, readMirror, takeFromClone, type Mirror } from './phase-mirror';
import { readPhaseState, writePhaseState } from './phase-state';
import { PhaseStepError } from './phase-step-error';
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
  /** The runner's repository of this koda repository, filled before the agent ran. */
  readonly mirrorDir: string;
  readonly assign: AssignPayload;
  readonly naxCommand: readonly string[];
  readonly env: Record<string, string | undefined>;
  readonly spawn: (argv: readonly string[], options: SpawnNaxOptions) => SpawnHandle;
  readonly nowMs: () => number;
  readonly isCancelled?: () => boolean;
  /** Told the commits as soon as they are judged, before a gate (host code) can rewrite the job folder. */
  readonly onJudged?: (commits: JudgedCommits) => void;
}

type Identity = GateStepInput['assign']['gitIdentity'];
// GIT_AUTHOR_*/GIT_COMMITTER_* env outrank `-c user.*`, so the job identity goes in as env (D69).
const identityEnv = ({ name, email }: Identity) => ({ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email });

const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The commit of a merge the agent left open, or null. */
async function openMerge(repoDir: string): Promise<string | null> {
  const text = await textOf(join(repoDir, '.git', 'MERGE_HEAD'));
  if (text === null) return null;
  if (!OBJECT_ID.test(text.trim())) throw new Error('MERGE_HEAD is no single commit');
  return text.trim();
}

/**
 * The commit the gates judge and Task 5 pushes, made in the mirror: the agent's HEAD, what the disk holds on top of
 * it, and a merge the agent left open concluded. `newLinks` when the agent added a nested repository.
 */
async function commitFinalTree(mirror: Mirror, input: GateStepInput, startSha: string, unchanged: RawHashes): Promise<{ head: string; gatedSha: string; kept: string[] } | { head: string; newLinks: string[] }> {
  const { git, repoDir, assign } = input;
  const head = (await git.ok(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: repoDir, env: NO_REPLACE })).trim();
  const merging = await openMerge(repoDir);
  await takeFromClone(mirror, head, 'agent');
  if (merging !== null) await takeFromClone(mirror, merging, 'merge');
  const built = await workTreeTree(mirror, head, startSha, unchanged);
  if (!built.ok) return { head, newLinks: built.newLinks };
  if (merging === null && built.tree === await readMirror(mirror, ['rev-parse', `${head}^{tree}`])) return { head, gatedSha: head, kept: built.kept };
  const phase = assign.phase;
  const message = `chore: mission ${phase?.missionName} phase ${phase?.number}, left uncommitted by the agent`;
  const parents = [head, ...(merging === null ? [] : [merging])].flatMap((parent) => ['-p', parent]);
  const gatedSha = await readMirror(mirror, ['commit-tree', built.tree, ...parents, '-m', message], { env: identityEnv(assign.gitIdentity) });
  return { head, gatedSha, kept: built.kept };
}

async function refuse(mirror: Mirror, jobDir: string, range: { startSha: string; gatedSha: string }, paths: string[]): Promise<GateStepStart> {
  const diff = await protectedDiff({ git: mirror.git, repoDir: mirror.dir, ...range, paths });
  const path = join(jobDir, VIOLATIONS_FILE);
  await writeFile(`${path}.tmp`, JSON.stringify({ paths, diff }), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
  return { kind: 'violations', paths, diff };
}

/**
 * Missions design §4 steps 5-6, once the agent and its processes have ended: commit, the protected paths, and the
 * gates. On a violation no gate starts. All of it is judged in the runner's mirror, not in the clone.
 */
export async function startGateStep(input: GateStepInput): Promise<GateStepStart> {
  const { git, repoDir, jobDir, assign, mirrorDir } = input;
  const state = await readPhaseState(jobDir);
  const phase = assign.phase;
  if (state === null || phase === undefined) throw new Error('phase state not readable');
  // Before any git call: the settings decide what git runs and where it reads.
  if (!await gitSettingsUnchanged(repoDir, state)) throw new PhaseStepError(GIT_SETTINGS_CHANGED);
  const mirror: Mirror = { git, dir: mirrorDir, repoDir };
  const { startSha, defaultSha } = state;
  await copyExcludes(mirror);
  const made = await commitFinalTree(mirror, input, startSha, state.unchanged ?? {});
  if ('newLinks' in made) return refuse(mirror, jobDir, { startSha, gatedSha: made.head }, made.newLinks);
  const { gatedSha } = made;
  await readMirror(mirror, ['update-ref', 'refs/koda/gated', gatedSha]);
  await writePhaseState(jobDir, { ...state, gatedSha });
  input.onJudged?.({ startSha, defaultSha, gatedSha });
  const patterns = phase.protectedPaths;
  const committed = await protectedPathViolations({ git, repoDir: mirror.dir, startSha, defaultSha, gatedSha, patterns });
  const untracked = await untrackedProtected({ git, repoDir, patterns, env: mirrorEnv(mirror) });
  const content = await contentViolations({ mirror, patterns, untracked, unchanged: new Set(made.kept) });
  const paths = [...new Set([...committed, ...untracked, ...content])].sort();
  if (paths.length > 0) return refuse(mirror, jobDir, { startSha, gatedSha }, paths);
  // So that the gates see a clean checkout.
  await giveToClone(mirror, gatedSha, phase.branch);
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

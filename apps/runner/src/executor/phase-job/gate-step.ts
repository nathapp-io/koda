import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import { CANCELLED_REASON } from '../../credentials/broker';
import type { Git } from '../git';
import type { SpawnHandle } from '../job-executor';
import type { SpawnNaxOptions } from '../nax-process';
import { GATES_EXIT_FILE, GATES_STDERR_FILE, GATES_STDOUT_FILE, gateArgv, type GateExit } from './gates';
import { readPhaseState } from './phase-state';
import { protectedDiff, protectedPathViolations } from './protected-paths';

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

/** So that the gates judge what is pushed: everything the agent left goes into a commit, a resolved merge included. */
async function commitLeftover({ git, repoDir, assign }: GateStepInput, missionName: string, number: number): Promise<void> {
  const cwd = { cwd: repoDir };
  await git.ok(['add', '-A'], cwd);
  const merging = (await git.run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], cwd)).code === 0;
  if (!merging && (await git.run(['diff', '--cached', '--quiet'], cwd)).code === 0) return;
  const { name, email } = assign.gitIdentity;
  const message = `chore: mission ${missionName} phase ${number}, left uncommitted by the agent`;
  await git.ok(['-c', `user.name=${name}`, '-c', `user.email=${email}`, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-q', '-m', message], {
    cwd: repoDir,
    // GIT_AUTHOR_*/GIT_COMMITTER_* env outrank `-c user.*`, so the job identity is repeated as env (D69).
    env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email },
  });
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
  await commitLeftover(input, phase.missionName, phase.number);
  const { startSha, defaultSha } = state;
  const paths = await protectedPathViolations({ git, repoDir, startSha, defaultSha, patterns: phase.protectedPaths });
  if (paths.length > 0) {
    const diff = await protectedDiff({ git, repoDir, startSha, paths });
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

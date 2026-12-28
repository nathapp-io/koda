import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PhaseAssign } from '@nathapp/fleet-protocol';
import { CANCELLED_REASON, type CredentialProvider } from '../../credentials/broker';
import { errorMessage } from '../../errors';
import type { JobRow } from '../../journal/types';
import type { Logger } from '../../logger';
import { systemSleep } from '../../time';
import { NO_CREDENTIALS_REASON, isAuthFailure, type Git } from '../git';
import { PLAN_PUSH_BACKOFF_MS } from '../plan-commit';
import { assertCloneUrl } from '../workspace';
import { addsLfsFiles, LFS_NOT_SUPPORTED } from './phase-lfs';
import { resetMirrorSettings } from './phase-mirror';
import { remoteHolds, withRemote, type RemoteGit, type RemoteSettings } from './phase-remote';
import { readPhaseState } from './phase-state';
import { NO_REPLACE, protectedPathViolations } from './protected-paths';

export type PhasePush =
  | { readonly kind: 'pushed' | 'none'; readonly sha: string }
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: 'halted' }
  | { readonly kind: 'cancelled' };

export interface PhasePushStops {
  readonly isCancelled?: () => boolean;
  readonly isHalted?: () => boolean;
}

export interface PhasePushInput extends PhasePushStops {
  readonly git: Git;
  readonly mirrorDir: string;
  /** The commit the gates judged, and the only one pushed. */
  readonly gatedSha: string;
  readonly branch: string;
  readonly defaultBranch: string;
  readonly cloneUrl: string;
  readonly credentialHelper: string | null;
  readonly allowLocalCloneUrls: boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
  readonly settings?: RemoteSettings;
  /** Runs before each attempt, so that a later daemon knows the remote may hold the commit. */
  readonly beforeSend?: () => Promise<void>;
}

/** Refusals a later attempt cannot change. */
const REJECTED = /\[rejected\]|non-fast-forward|fetch first/i;
const COMMIT_CHANGED = 'commit changed';
/** The server's answer to a push token request of a job that was asked to stop. */
const REFUSED_AS_CANCELLED = 'git token: job_cancelled';
/** How often a running push looks for a halt or a cancel. */
const STOP_POLL_MS = 100;
/** In the job folder once a push was sent. */
export const PUSH_ATTEMPTED_FILE = 'push-attempted';

async function holdsGated(git: Git, mirrorDir: string, gatedSha: string): Promise<boolean> {
  const found = await git.run(['rev-parse', '-q', '--verify', 'refs/koda/gated'], { cwd: mirrorDir, env: { ...NO_REPLACE, GIT_DIR: mirrorDir } });
  return found.code === 0 && found.stdout.trim() === gatedSha;
}

const stopped = ({ isCancelled, isHalted }: PhasePushStops): PhasePush | null => {
  // Halted first: after a daemon crash the journal is closed and `isCancelled` would throw.
  if (isHalted?.() === true) return { kind: 'halted' };
  return isCancelled?.() === true ? { kind: 'cancelled' } : null;
};

/** Ends the call when a halt or a cancel arrives while it runs. */
async function untilStopped<T>(stops: PhasePushStops, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setInterval(() => { if (stopped(stops) !== null) controller.abort(); }, STOP_POLL_MS);
  try {
    return await call(controller.signal);
  } finally {
    clearInterval(timer);
  }
}

async function send(run: RemoteGit, input: PhasePushInput): Promise<PhasePush> {
  const { gatedSha, branch, cloneUrl, credentialHelper } = input;
  const args = ['push', '--porcelain', '--no-verify', '--no-follow-tags', '--no-recurse-submodules', '--', cloneUrl, `${gatedSha}:refs/heads/${branch}`];
  const sleep = input.sleep ?? systemSleep;
  for (let attempt = 0; ; attempt += 1) {
    const stop = stopped(input);
    if (stop !== null) return stop;
    await input.beforeSend?.();
    const result = await untilStopped(input, (signal) => run(args, { credentialHelper, signal }));
    // `=`: the remote already has the commit, as after a daemon that was killed between its push and its record.
    if (result.code === 0) return { kind: /^=\t/m.test(result.stdout) ? 'none' : 'pushed', sha: gatedSha };
    const during = stopped(input);
    if (during !== null) return during;
    if (REJECTED.test(`${result.stdout}\n${result.stderr}`)) return { kind: 'failed', reason: 'diverged' };
    if (isAuthFailure(result.stderr)) return { kind: 'failed', reason: NO_CREDENTIALS_REASON };
    const backoff = PLAN_PUSH_BACKOFF_MS[attempt];
    // A server that did not answer within the time limit is not asked again: the repository waits on this job.
    if (backoff === undefined || result.timedOut === true) return { kind: 'failed', reason: 'push failed' };
    await sleep(backoff);
  }
}

/**
 * Missions §4 step 7: exactly `gatedSha` to `refs/heads/<branch>` of the assigned URL, from the runner's mirror, whose
 * settings are written anew first. Never forced.
 */
export async function pushPhase(input: PhasePushInput): Promise<PhasePush> {
  const { git, mirrorDir, gatedSha, branch, defaultBranch, cloneUrl, allowLocalCloneUrls } = input;
  assertCloneUrl(cloneUrl, { allowLocalCloneUrls });
  if (branch === defaultBranch) return { kind: 'failed', reason: 'default branch' };
  await resetMirrorSettings(git, mirrorDir);
  if (!await holdsGated(git, mirrorDir, gatedSha)) return { kind: 'failed', reason: COMMIT_CHANGED };
  return withRemote(input, (run) => send(run, input));
}

/** The commits of a phase, as the daemon that judged them holds them. */
export interface JudgedCommits {
  readonly startSha: string;
  readonly defaultSha: string;
  readonly gatedSha: string;
}

export interface JudgedPushInput extends PhasePushStops {
  readonly git: Git;
  readonly credentials: CredentialProvider;
  readonly log: Logger;
  readonly job: JobRow;
  readonly jobDir: string;
  readonly mirrorDir: string;
  readonly allowLocalCloneUrls: boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
  /** Absent after a restart: the job folder's state is what is left. */
  readonly judged?: JudgedCommits;
  /** Read before the agent ran. Absent after a restart: they are read again. */
  readonly settings?: RemoteSettings;
}

/** Why no push token came; a wait that a closing daemon ended is a halt. */
function refusal(reason: string, stops: PhasePushStops): PhasePush {
  if (reason === REFUSED_AS_CANCELLED) return { kind: 'cancelled' };
  if (reason !== CANCELLED_REASON) return { kind: 'failed', reason: `push: ${reason}` };
  return stopped(stops) ?? { kind: 'halted' };
}

const release = ({ credentials, job, log }: JudgedPushInput): Promise<void> =>
  // It must not replace the outcome of the push; the token is forgotten before anything here can fail.
  credentials.release(job).catch((error: unknown) => log.warn('push credentials could not be released', { jobId: job.jobId, error: errorMessage(error) }));

/** Everything that can refuse the push is decided before the token that can push is asked for. */
async function attemptPush(input: JudgedPushInput, phase: PhaseAssign, commits: JudgedCommits): Promise<PhasePush> {
  const { git, credentials, job, jobDir, mirrorDir, allowLocalCloneUrls } = input;
  const state = await readPhaseState(jobDir);
  const changed: PhasePush = { kind: 'failed', reason: `push: ${COMMIT_CHANGED}` };
  const { startSha, defaultSha, gatedSha } = commits;
  if (state?.startSha !== startSha || state.defaultSha !== defaultSha || state.gatedSha !== gatedSha) return changed;
  await resetMirrorSettings(git, mirrorDir);
  if (!await holdsGated(git, mirrorDir, gatedSha)) return changed;
  if (await addsLfsFiles({ git, mirrorDir, startSha, defaultSha, gatedSha })) return { kind: 'failed', reason: LFS_NOT_SUPPORTED };
  const early = stopped(input);
  if (early !== null) return early;
  const paths = await protectedPathViolations({ git, repoDir: mirrorDir, startSha, defaultSha, gatedSha, patterns: phase.protectedPaths, env: { GIT_DIR: mirrorDir } });
  if (paths.length > 0) return { kind: 'failed', reason: 'push: protected paths changed' };
  if (credentials.pushToken === undefined) return { kind: 'failed', reason: 'push: no push token' };
  try {
    const granted = await credentials.pushToken(job, () => stopped(input) !== null);
    if (!granted.ok) return refusal(granted.reason, input);
    const pushed = await pushPhase({
      git, mirrorDir, gatedSha, branch: phase.branch, defaultBranch: job.assign.repo.defaultBranch, cloneUrl: job.assign.repo.cloneUrl,
      credentialHelper: granted.helper, allowLocalCloneUrls, isCancelled: input.isCancelled, isHalted: input.isHalted, settings: input.settings,
      beforeSend: () => writeFile(join(jobDir, PUSH_ATTEMPTED_FILE), '', { mode: 0o600 }),
      ...(input.sleep ? { sleep: input.sleep } : {}), ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    });
    return pushed.kind === 'failed' ? { kind: 'failed', reason: `push: ${pushed.reason}` } : pushed;
  } finally {
    await release(input);
  }
}

/** With a read token only, after whatever token the job held was dropped. A question that fails answers no. */
async function askRemote(input: JudgedPushInput, branch: string, gatedSha: string): Promise<boolean> {
  const { git, credentials, job, mirrorDir, allowLocalCloneUrls, timeoutMs, settings } = input;
  await release(input);
  try {
    const acquired = await credentials.acquire(job, { wait: true, isCancelled: () => input.isHalted?.() === true });
    if (!acquired.ok) return false;
    await resetMirrorSettings(git, mirrorDir);
    const remote = { git, mirrorDir, cloneUrl: job.assign.repo.cloneUrl, allowLocalCloneUrls, settings, ...(timeoutMs === undefined ? {} : { timeoutMs }) };
    // Ended by a halt only: after a cancel this question still decides how the job ended.
    return await untilStopped({ isHalted: input.isHalted }, (signal) => remoteHolds(remote, branch, gatedSha, { credentialHelper: acquired.credentials.helper, signal }));
  } catch (error) {
    input.log.warn('the remote could not be asked about the push', { jobId: job.jobId, error: errorMessage(error) });
    return false;
  } finally {
    await release(input);
  }
}

const sent = (jobDir: string): Promise<boolean> => stat(join(jobDir, PUSH_ATTEMPTED_FILE)).then(() => true, () => false);

/**
 * The push of a judged phase. The token that can push is dropped as soon as the push ended. Once a push was sent, by
 * this daemon or an earlier one, any other ending first asks the remote: a commit it holds was pushed. The caller has
 * ended every process of the job; nothing here reads the clone. A failure's reason is the job's reason as it stands.
 */
export async function pushJudgedPhase(input: JudgedPushInput): Promise<PhasePush> {
  const state = await readPhaseState(input.jobDir);
  const phase = input.job.assign.phase;
  const commits = input.judged ?? (state?.gatedSha === undefined ? undefined : { ...state, gatedSha: state.gatedSha });
  if (commits === undefined || phase === undefined) return { kind: 'failed', reason: `push: ${COMMIT_CHANGED}` };
  const before = await sent(input.jobDir);
  const outcome = await attemptPush(input, phase, commits);
  if (outcome.kind === 'pushed' || outcome.kind === 'none' || outcome.kind === 'halted') return outcome;
  if (!before && !await sent(input.jobDir)) return outcome;
  // A halted run asks nothing and reports nothing: the next daemon does both.
  if (input.isHalted?.() === true) return { kind: 'halted' };
  return await askRemote(input, phase.branch, commits.gatedSha) ? { kind: 'none', sha: commits.gatedSha } : outcome;
}

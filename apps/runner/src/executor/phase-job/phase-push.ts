import { CANCELLED_REASON, type CredentialProvider } from '../../credentials/broker';
import { errorMessage } from '../../errors';
import type { JobRow } from '../../journal/types';
import type { Logger } from '../../logger';
import { systemSleep } from '../../time';
import { NO_CREDENTIALS_REASON, isAuthFailure, type Git } from '../git';
import { PLAN_PUSH_BACKOFF_MS } from '../plan-commit';
import { assertCloneUrl, transportEnv } from '../workspace';
import { addsLfsFiles, LFS_NOT_SUPPORTED } from './phase-lfs';
import { resetMirrorSettings } from './phase-mirror';
import { readPhaseState } from './phase-state';
import { NO_REPLACE } from './protected-paths';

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
}

/** Refusals a later attempt cannot change. */
const REJECTED = /\[rejected\]|non-fast-forward|fetch first/i;
const COMMIT_CHANGED = 'commit changed';
/** The server's answer to a push token request of a job that was asked to stop. */
const REFUSED_AS_CANCELLED = 'git token: job_cancelled';

async function holdsGated(git: Git, mirrorDir: string, gatedSha: string): Promise<boolean> {
  const found = await git.run(['rev-parse', '-q', '--verify', 'refs/koda/gated'], { cwd: mirrorDir, env: { ...NO_REPLACE, GIT_DIR: mirrorDir } });
  return found.code === 0 && found.stdout.trim() === gatedSha;
}

const stopped = ({ isCancelled, isHalted }: PhasePushStops): PhasePush | null => {
  // Halted first: after a daemon crash the journal is closed and `isCancelled` would throw.
  if (isHalted?.() === true) return { kind: 'halted' };
  return isCancelled?.() === true ? { kind: 'cancelled' } : null;
};

/**
 * Missions §4 step 7: exactly `gatedSha` to `refs/heads/<branch>` of the assigned URL, from the runner's mirror, whose
 * settings are written anew first. Never forced.
 */
export async function pushPhase(input: PhasePushInput): Promise<PhasePush> {
  const { git, mirrorDir, gatedSha, branch, defaultBranch, cloneUrl, credentialHelper, allowLocalCloneUrls } = input;
  assertCloneUrl(cloneUrl, { allowLocalCloneUrls });
  if (branch === defaultBranch) return { kind: 'failed', reason: 'default branch' };
  await resetMirrorSettings(git, mirrorDir);
  if (!await holdsGated(git, mirrorDir, gatedSha)) return { kind: 'failed', reason: COMMIT_CHANGED };
  const args = ['push', '--porcelain', '--no-verify', '--no-follow-tags', '--no-recurse-submodules', '--', cloneUrl, `${gatedSha}:refs/heads/${branch}`];
  const sleep = input.sleep ?? systemSleep;
  for (let attempt = 0; ; attempt += 1) {
    const stop = stopped(input);
    if (stop !== null) return stop;
    const result = await git.run(args, {
      cwd: mirrorDir, credentialHelper, fileProtocol: allowLocalCloneUrls ? 'always' : 'never',
      env: { ...transportEnv(allowLocalCloneUrls), ...NO_REPLACE, GIT_DIR: mirrorDir },
    });
    // `=`: the remote already has the commit, as after a daemon that was killed between its push and its record.
    if (result.code === 0) return { kind: /^=\t/m.test(result.stdout) ? 'none' : 'pushed', sha: gatedSha };
    if (REJECTED.test(`${result.stdout}\n${result.stderr}`)) return { kind: 'failed', reason: 'diverged' };
    if (isAuthFailure(result.stderr)) return { kind: 'failed', reason: NO_CREDENTIALS_REASON };
    const backoff = PLAN_PUSH_BACKOFF_MS[attempt];
    if (backoff === undefined) return { kind: 'failed', reason: 'push failed' };
    await sleep(backoff);
  }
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
}

/** Why no push token came; a wait that a closing daemon ended is a halt. */
function refusal(reason: string, stops: PhasePushStops): PhasePush {
  if (reason === REFUSED_AS_CANCELLED) return { kind: 'cancelled' };
  if (reason !== CANCELLED_REASON) return { kind: 'failed', reason: `push: ${reason}` };
  return stopped(stops) ?? { kind: 'halted' };
}

/**
 * The push of a judged phase. Everything that can refuse it is decided before the token that can push is asked for,
 * and that token is dropped as soon as the push ended. The caller has ended every process of the job; nothing here
 * reads the clone. A failure's reason is the job's reason as it stands.
 */
export async function pushJudgedPhase(input: JudgedPushInput): Promise<PhasePush> {
  const { git, credentials, job, jobDir, mirrorDir, allowLocalCloneUrls } = input;
  const state = await readPhaseState(jobDir);
  const phase = job.assign.phase;
  const changed: PhasePush = { kind: 'failed', reason: `push: ${COMMIT_CHANGED}` };
  if (state?.gatedSha === undefined || phase === undefined) return changed;
  const { startSha, defaultSha, gatedSha } = state;
  await resetMirrorSettings(git, mirrorDir);
  if (!await holdsGated(git, mirrorDir, gatedSha)) return changed;
  if (await addsLfsFiles({ git, mirrorDir, startSha, defaultSha, gatedSha })) return { kind: 'failed', reason: LFS_NOT_SUPPORTED };
  const early = stopped(input);
  if (early !== null) return early;
  try {
    const granted = await credentials.pushToken?.(job, () => stopped(input) !== null) ?? { ok: true as const };
    if (!granted.ok) return refusal(granted.reason, input);
    const acquired = await credentials.acquire(job, { wait: false });
    if (!acquired.ok) return { kind: 'failed', reason: `push: ${acquired.reason}` };
    const pushed = await pushPhase({
      git, mirrorDir, gatedSha, branch: phase.branch, defaultBranch: job.assign.repo.defaultBranch, cloneUrl: job.assign.repo.cloneUrl,
      credentialHelper: acquired.credentials.helper, allowLocalCloneUrls, isCancelled: input.isCancelled, isHalted: input.isHalted,
      ...(input.sleep ? { sleep: input.sleep } : {}),
    });
    return pushed.kind === 'failed' ? { kind: 'failed', reason: `push: ${pushed.reason}` } : pushed;
  } finally {
    // It must not replace the outcome of the push; the token is forgotten before anything here can fail.
    await credentials.release(job).catch((error: unknown) => input.log.warn('push credentials could not be released', { jobId: job.jobId, error: errorMessage(error) }));
  }
}

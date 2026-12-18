import { delimiter } from 'node:path';
import { THREAD_PR_LIMITS, type ThreadPrError, type ThreadPublishedPr } from '@nathapp/fleet-protocol';
import type { AcquireResult, CredentialProvider, JobCredentials, RepoCredentialProvider } from '../credentials/broker';
import type { JobRow } from '../journal/types';
import type { Logger } from '../logger';
import { sanitizeDiagnostic } from '../diagnostics';
import { DeadlineError, raiseIfInterrupted, StoppedError, type ProcResult } from '../executor/config-job/types';
import type { Git } from '../executor/git';
import { openPullRequest } from '../executor/config-job/open-pr';
import { pushThreadBranch } from './thread-push';

/**
 * US-013: one PROJECT worktree's repository, which a publication pushes to and opens its pull request on. Absent, the
 * job's own repository is used, exactly as before this feature.
 */
export interface ThreadPrRepo {
  /** The repository a token is acquired for (`acquireRepo`), because the job's own token is not r1's. */
  readonly repoId: string;
  /** `owner/name`, the slug the pull request is opened on. */
  readonly slug: string;
  /** The clone URL the worktree's `origin` names; a push refuses when it still does not. */
  readonly cloneUrl: string;
  /** The branch the pull request is opened against. */
  readonly baseRef: string;
  /**
   * branch fix B4: the forge this repository lives on, so the PR step runs the target's `gh` or `glab` rather than
   * the session job's bookkeeping anchor repository's. Absent from a worktree of an older API, where the job's own
   * repository's provider answers as before.
   */
  readonly provider?: 'github' | 'gitlab';
  /** The forge host the repository names, when it names one. */
  readonly host?: string;
}

/**
 * US-013: what a PR step may reach on the credential provider — the job's own credentials, and a named repository's
 * when the broker wires them (a PROJECT session's job has no repository of its own).
 */
export type ThreadPrCredentials = CredentialProvider & Partial<Pick<RepoCredentialProvider, 'acquireRepo' | 'releaseRepo'>>;

export interface ThreadPullRequestInput {
  readonly git: Git;
  readonly credentials: ThreadPrCredentials;
  readonly row: JobRow;
  readonly worktree: string;
  readonly feature: string;
  readonly title: string;
  readonly prBody: string;
  /** US-013: the worktree's own repository for a PROJECT worktree; absent, the job's repository. */
  readonly repo?: ThreadPrRepo;
  readonly runTool: (argv: readonly string[], env: Readonly<Record<string, string | undefined>>) => Promise<ProcResult>;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly isCancelled: () => boolean;
  readonly sleep: (ms: number) => Promise<void>;
  readonly timeoutMs: () => number;
  readonly log: Logger;
}

function validPrNumber(url: string): number | null {
  if (Buffer.byteLength(url, 'utf8') > THREAD_PR_LIMITS.maxUrlChars || !/^https?:\/\//i.test(url)) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  const match = url.match(/\/(?:pull|merge_requests)\/(\d+)(?:[/?#]|$)/i);
  if (!match?.[1]) return null;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) && number >= 1 && number <= THREAD_PR_LIMITS.maxNumber ? number : null;
}

/**
 * A `pr` failure for the `published` line. `detail` is optional there and must be non-empty text
 * (`parseThreadLine` drops an empty one, and `publishedLineFits` refuses the line), so a failure with nothing to
 * say — a silent push, a tool that printed no output — carries the error code alone.
 */
function prFailure(error: ThreadPrError, detail: string): ThreadPublishedPr {
  const text = sanitizeDiagnostic(detail).slice(0, THREAD_PR_LIMITS.maxDetailChars);
  return text === '' ? { error } : { error, detail: text };
}

/**
 * What one publish path's PR step answered: the outcome that goes on the `published` line, or `stopped` — the run was
 * halted or cancelled while the step was pending, so the step has no forge answer to report. A `StoppedError` is the
 * one error that is not an outcome; any other throw from a host's own step is still a successful local publication,
 * reported as `pr_failed` rather than failing the commit.
 *
 * Each publish path decides what a stop leaves behind: a live session writes no line at all, while a no-session
 * PUBLISH job still reports its local commit (US-005) and only drops the `pr` from that line.
 */
export type ThreadPrStepOutcome = { kind: 'pr'; pr: ThreadPublishedPr } | { kind: 'stopped' };

/** Run the host's PR step for one publication, keeping its one stopped/outcome rule in a single place. */
export async function runThreadPrStep(step: () => Promise<ThreadPublishedPr>): Promise<ThreadPrStepOutcome> {
  try {
    return { kind: 'pr', pr: await step() };
  } catch (error) {
    if (error instanceof StoppedError) return { kind: 'stopped' };
    return { kind: 'pr', pr: prFailure('pr_failed', error instanceof Error ? error.message : String(error)) };
  }
}

/** Acquire the token of `repo` — a PROJECT worktree's repository — or answer why no PR can be opened. */
async function acquireRepo(
  credentials: ThreadPrCredentials, row: JobRow, repo: ThreadPrRepo, isCancelled: () => boolean,
): Promise<AcquireResult> {
  const acquire = credentials.acquireRepo;
  // A runner wired without repository credentials cannot ask for this repository's token: never fall back to the
  // job's own, which is another repository's (or none at all, for a PROJECT session).
  if (acquire === undefined) return { ok: false, reason: 'no repository credentials' };
  return acquire.call(credentials, row, { repoId: repo.repoId, cloneUrl: repo.cloneUrl }, { wait: true, isCancelled });
}

/** Acquire job credentials, safely push the feature branch, and create/find its draft PR or MR. */
export async function publishThreadPullRequest(input: ThreadPullRequestInput): Promise<ThreadPublishedPr> {
  let outcome: ThreadPublishedPr;
  try {
    // The acquire belongs inside this block: `CredentialBroker.acquire` registers token demand, opens the epoch's
    // socket and writes the job's shims BEFORE it waits for a token, so a refusal, a timeout — or an acquire that
    // throws — leaves those resources behind unless `release` below runs for it too.
    const acquired = input.repo === undefined
      ? await input.credentials.acquire(input.row, { wait: true, isCancelled: input.isCancelled })
      : await acquireRepo(input.credentials, input.row, input.repo, input.isCancelled);
    outcome = acquired.ok ? await pushAndOpenPr(input, acquired.credentials) : { error: 'no_credentials' };
  } catch (error) {
    if (error instanceof StoppedError) throw error;
    outcome = error instanceof DeadlineError ? prFailure('pr_failed', 'timed out') : prFailure('pr_failed', error instanceof Error ? error.message : String(error));
  } finally {
    // Release is best-effort: it must not replace either a selected result or a stop signal.
    try {
      if (input.repo === undefined) await input.credentials.release(input.row);
      else await input.credentials.releaseRepo?.call(input.credentials, input.row, input.repo.repoId);
    } catch (error) {
      input.log.warn('thread PR credential release failed', { error: sanitizeDiagnostic(error instanceof Error ? error.message : String(error)) });
    }
  }
  return outcome;
}

/** Push the feature branch with the acquired helper, then open or find its draft PR. */
async function pushAndOpenPr(input: ThreadPullRequestInput, credentials: JobCredentials): Promise<ThreadPublishedPr> {
  const pushed = await pushThreadBranch({
    git: input.git, worktree: input.worktree, feature: input.feature,
    cloneUrl: input.repo?.cloneUrl ?? input.row.assign.repo.cloneUrl,
    credentialHelper: credentials.helper, timeoutMs: input.timeoutMs, sleep: input.sleep,
    isCancelled: input.isCancelled,
  });
  if (pushed.kind === 'stopped') throw new StoppedError();
  if (pushed.kind === 'rejected') return { error: 'push_rejected' };
  if (pushed.kind === 'no_credentials') return { error: 'no_credentials' };
  if (pushed.kind === 'failed') return pushed.detail === undefined ? { error: 'push_failed' } : { error: 'push_failed', detail: pushed.detail };

  const inheritedPath = input.baseEnv.PATH ?? '';
  const binDir = credentials.binDir;
  const env = { ...input.baseEnv, PATH: binDir ? `${binDir}${inheritedPath ? delimiter + inheritedPath : ''}` : inheritedPath };
  const pr = await openPullRequest({
    run: async (argv) => {
      const result = await input.runTool(argv, env);
      raiseIfInterrupted(result);
      return result;
    },
    provider: input.repo?.provider ?? input.row.assign.repo.provider,
    repoSlug: input.repo?.slug ?? `${input.row.assign.repo.owner}/${input.row.assign.repo.name}`,
    base: input.repo?.baseRef ?? input.row.assign.ref,
    head: `feat/${input.feature}`,
    title: input.title,
    body: input.prBody,
    draft: true,
  });
  if (!pr.ok) {
    // US-014 (PUBLISH-BUG-3): a failed step reports what the forge said. A URL in that text is not a proxy for a bad
    // URL — `glab` prints the API endpoint of the request it refused — so the output goes through `prFailure` as it
    // is, sanitised and bounded like any other detail.
    return prFailure('pr_failed', pr.output);
  }
  const number = validPrNumber(pr.url);
  return number === null ? prFailure('pr_failed', 'unexpected PR URL') : { url: pr.url, number, created: pr.created };
}

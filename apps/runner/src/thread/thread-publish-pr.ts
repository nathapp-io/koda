import { delimiter } from 'node:path';
import { THREAD_PR_LIMITS, type ThreadPublishedPr } from '@nathapp/fleet-protocol';
import type { CredentialProvider } from '../credentials/broker';
import type { JobRow } from '../journal/types';
import type { Logger } from '../logger';
import { sanitizeDiagnostic } from '../diagnostics';
import { DeadlineError, raiseIfInterrupted, StoppedError, type ProcResult } from '../executor/config-job/types';
import type { Git } from '../executor/git';
import { openPullRequest } from '../executor/config-job/open-pr';
import { pushThreadBranch } from './thread-push';

export interface ThreadPullRequestInput {
  readonly git: Git;
  readonly credentials: CredentialProvider;
  readonly row: JobRow;
  readonly worktree: string;
  readonly feature: string;
  readonly title: string;
  readonly prBody: string;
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

function prFailure(detail: string): ThreadPublishedPr {
  return { error: 'pr_failed', detail: sanitizeDiagnostic(detail).slice(0, THREAD_PR_LIMITS.maxDetailChars) };
}

/**
 * What one publish path's PR step answered: the outcome that goes on the `published` line, or `stopped` — the run was
 * halted or cancelled while the step was pending, and then no line is written at all (there is no publication verdict
 * left to report). A `StoppedError` is the one error that is not an outcome; any other throw from a host's own step is
 * still a successful local publication, reported as `pr_failed` rather than failing the commit.
 */
export type ThreadPrStepOutcome = { kind: 'pr'; pr: ThreadPublishedPr } | { kind: 'stopped' };

/** Run the host's PR step for one publication, keeping its one stopped/outcome rule in a single place. */
export async function runThreadPrStep(step: () => Promise<ThreadPublishedPr>): Promise<ThreadPrStepOutcome> {
  try {
    return { kind: 'pr', pr: await step() };
  } catch (error) {
    if (error instanceof StoppedError) return { kind: 'stopped' };
    return { kind: 'pr', pr: prFailure(error instanceof Error ? error.message : String(error)) };
  }
}

/** Acquire job credentials, safely push the feature branch, and create/find its draft PR or MR. */
export async function publishThreadPullRequest(input: ThreadPullRequestInput): Promise<ThreadPublishedPr> {
  const acquired = await input.credentials.acquire(input.row, { wait: true, isCancelled: input.isCancelled });
  if (!acquired.ok) return { error: 'no_credentials' };

  let outcome: ThreadPublishedPr;
  try {
    const pushed = await pushThreadBranch({
      git: input.git, worktree: input.worktree, feature: input.feature,
      credentialHelper: acquired.credentials.helper, timeoutMs: input.timeoutMs, sleep: input.sleep,
    });
    if (pushed.kind === 'rejected') outcome = { error: 'push_rejected' };
    else if (pushed.kind === 'no_credentials') outcome = { error: 'no_credentials' };
    else if (pushed.kind === 'failed') outcome = { error: 'push_failed', detail: pushed.detail };
    else {
      const inheritedPath = input.baseEnv.PATH ?? '';
      const binDir = acquired.credentials.binDir;
      const env = { ...input.baseEnv, PATH: binDir ? `${binDir}${inheritedPath ? delimiter + inheritedPath : ''}` : inheritedPath };
      const pr = await openPullRequest({
        run: async (argv) => {
          const result = await input.runTool(argv, env);
          raiseIfInterrupted(result);
          return result;
        },
        provider: input.row.assign.repo.provider,
        repoSlug: `${input.row.assign.repo.owner}/${input.row.assign.repo.name}`,
        base: input.row.assign.ref,
        head: `feat/${input.feature}`,
        title: input.title,
        body: input.prBody,
        draft: true,
      });
      if (!pr.ok) {
        // openPullRequest only returns a URL it can parse; preserve the stricter contract for an invalid scheme too.
        outcome = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/i.test(pr.output) || /\b(?:javascript|data|file):/i.test(pr.output)
          ? prFailure('unexpected PR URL')
          : prFailure(pr.output);
      } else {
        const number = validPrNumber(pr.url);
        outcome = number === null ? prFailure('unexpected PR URL') : { url: pr.url, number, created: pr.created };
      }
    }
  } catch (error) {
    if (error instanceof StoppedError) throw error;
    outcome = error instanceof DeadlineError ? prFailure('timed out') : prFailure(error instanceof Error ? error.message : String(error));
  } finally {
    // Release is best-effort: it must not replace either a selected result or a stop signal.
    try {
      await input.credentials.release(input.row);
    } catch (error) {
      input.log.warn('thread PR credential release failed', { error: sanitizeDiagnostic(error instanceof Error ? error.message : String(error)) });
    }
  }
  return outcome;
}

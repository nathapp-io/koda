import { THREAD_PR_LIMITS } from '@nathapp/fleet-protocol';
import { sanitizeDiagnostic } from '../diagnostics';
import { isAuthFailure, type Git } from '../executor/git';
import { PLAN_PUSH_BACKOFF_MS } from '../executor/plan-commit';

export interface ThreadPushInput {
  readonly git: Git;
  readonly worktree: string;
  readonly feature: string;
  readonly credentialHelper: string | null;
  readonly timeoutMs: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export type ThreadPushOutcome =
  | { kind: 'pushed' }
  | { kind: 'rejected' }
  | { kind: 'no_credentials' }
  /**
   * A push that never reported why it failed (a timeout before any stderr, an empty diagnostic) carries no
   * `detail` at all: the `published` line's contract is non-empty text, so an empty string would make the line
   * unfittable and turn a successful local commit into `publish_failed`.
   */
  | { kind: 'failed'; detail?: string };

/** Push a thread branch without ever overwriting a newer remote tip. */
export async function pushThreadBranch(input: ThreadPushInput): Promise<ThreadPushOutcome> {
  let lastStderr = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const branch = `feat/${input.feature}`;
    const push = await input.git.run(
      ['push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`],
      { cwd: input.worktree, credentialHelper: input.credentialHelper, timeoutMs: input.timeoutMs() },
    );
    if (push.code === 0) return { kind: 'pushed' };
    lastStderr = push.stderr;
    if (/non-fast-forward|\[rejected\]/i.test(push.stderr)) return { kind: 'rejected' };
    if (isAuthFailure(push.stderr)) return { kind: 'no_credentials' };
    const backoff = PLAN_PUSH_BACKOFF_MS[attempt];
    if (backoff !== undefined) await input.sleep(backoff);
  }
  const detail = sanitizeDiagnostic(lastStderr).slice(0, THREAD_PR_LIMITS.maxDetailChars);
  return detail === '' ? { kind: 'failed' } : { kind: 'failed', detail };
}

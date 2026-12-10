import { THREAD_PR_LIMITS } from '@nathapp/fleet-protocol';
import { sanitizeDiagnostic } from '../diagnostics';
import { isAuthFailure, type Git } from '../executor/git';
import { PLAN_PUSH_BACKOFF_MS } from '../executor/plan-commit';

export interface ThreadPushInput {
  readonly git: Git;
  readonly worktree: string;
  readonly feature: string;
  /** US-006: the repo's own clone URL, which `origin` must still name when the push runs. */
  readonly cloneUrl: string;
  readonly credentialHelper: string | null;
  readonly timeoutMs: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /**
   * US-014 (PUBLISH-BUG-2): whether the run this push belongs to was cancelled. Read before every attempt, so a
   * halt or a cancel stops the retries instead of pushing for a run nobody is waiting on. A single attempt is never
   * interrupted: the push is checked between attempts, and `timeoutMs` bounds the one in flight.
   */
  readonly isCancelled: () => boolean;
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
  | { kind: 'failed'; detail?: string }
  /** US-014 (PUBLISH-BUG-2): the run was cancelled, so the retries stopped before the next attempt. */
  | { kind: 'stopped' };

/**
 * US-006: the transport and URL settings a `full`-mode agent can write into the worktree's own `.git/config` and
 * then use to send the job's write token somewhere else (`http.proxy` plus `http.sslVerify=false`). Anchored,
 * because `git config --get-regexp` matches anywhere inside a key: `http.proxy` would also select
 * `http.proxyAuthMethod`. The key names are the design's list; `http.<url>.*` and `url.<base>.*` are one entry each
 * per shape git accepts.
 */
const UNSAFE_CONFIG_KEY_RE = [
  '^http\\.proxy$',
  '^http\\..*\\.proxy$',
  '^http\\.sslverify$',
  '^http\\..*\\.sslverify$',
  // The URL-scoped forms too (`http.<url>.sslCAInfo`): git applies them over the global key for a matching URL.
  '^http\\.(.*\\.)?sslcainfo$',
  '^http\\.(.*\\.)?sslcapath$',
  // A resolve override pins the forge host to another address; with a trusted CA above it would carry the token.
  '^http\\.(.*\\.)?curloptresolve$',
  '^url\\..*\\.insteadof$',
  '^url\\..*\\.pushinsteadof$',
  '^remote\\.origin\\.pushurl$',
  '^remote\\.origin\\.proxy$',
  '^core\\.sshcommand$',
  '^core\\.gitproxy$',
].join('|');

/**
 * US-006: the guard refuses instead of overriding. A `-c http.proxy=` override would also discard a proxy the
 * runner host's own global config needs, and pushing to an explicit URL instead of `origin` stops updating the
 * remote-tracking ref. So the argv only gains the two settings that tighten the transport: TLS verification on, and
 * no tag following.
 */
const PUSH_SAFETY_ARGS = ['-c', 'http.sslVerify=true', '-c', 'push.followTags=false'] as const;

const refusal = (key: string): ThreadPushOutcome => ({
  kind: 'failed',
  detail: sanitizeDiagnostic(`unsafe git config: ${key}`).slice(0, THREAD_PR_LIMITS.maxDetailChars),
});

/**
 * US-006: the first key that lets the worktree's own config redirect this push, `'remote.origin.url'` when `origin`
 * would not carry exactly the repo's clone URL, `'unreadable'` when git cannot read the config at all, or `null`.
 * Both reads are unauthenticated: neither may run the job's credential helper.
 */
async function unsafeConfigKey(input: ThreadPushInput): Promise<string | null> {
  const read = { cwd: input.worktree, credentialHelper: null, timeoutMs: input.timeoutMs() } as const;
  // `--name-only` drops the value column the guard never reads, so a value containing a space cannot blur the key.
  const unsafe = await input.git.run(
    ['config', '--show-scope', '--includes', '--get-regexp', '--name-only', UNSAFE_CONFIG_KEY_RE],
    read,
  );
  // git answers 1 when the pattern matched nothing; anything else non-zero is a config it could not read.
  if (unsafe.code !== 0 && unsafe.code !== 1) return 'unreadable';
  // A listing that was cut short is not a clean one: `createGit` reports an overflow as exit 1 with no stdout.
  if (unsafe.stdoutOverflow) return 'unreadable';
  for (const line of unsafe.stdout.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const scope = line.slice(0, tab);
    // Global and system config belong to the runner's own service user (trusted); only what the agent can write counts.
    if (scope === 'local' || scope === 'worktree') return line.slice(tab + 1);
  }
  // Without a pushurl, git pushes to every configured URL, so a second value (or another repo) is as unsafe as a key.
  const origin = await input.git.run(['config', '--get-all', 'remote.origin.url'], read);
  // Only the final newline terminates the output; an empty line before it is a configured value.
  const urls = origin.code === 0 ? origin.stdout.replace(/\n$/, '').split('\n') : [];
  return urls.length === 1 && urls[0] !== '' && urls[0] === input.cloneUrl ? null : 'remote.origin.url';
}

/** Push a thread branch without ever overwriting a newer remote tip. */
export async function pushThreadBranch(input: ThreadPushInput): Promise<ThreadPushOutcome> {
  const branch = `feat/${input.feature}`;
  let lastStderr = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // US-014: before every attempt, which also reads a cancel that landed during the previous attempt's backoff.
    if (input.isCancelled()) return { kind: 'stopped' };
    // Every attempt, not just the first: a retry is a new chance for the worktree's config to have changed.
    const unsafe = await unsafeConfigKey(input);
    if (unsafe !== null) return refusal(unsafe);
    const push = await input.git.run(
      [...PUSH_SAFETY_ARGS, 'push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`],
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

import type { ThreadAssign, ThreadWebSearchBackend } from '@nathapp/fleet-protocol';
import { extractWebUrls, type WebExposure } from '@nathapp/nax-agent/web';
import type { Git } from '../../executor/git';
import type { ThreadWebInput } from '../session-factory';
import type { ThreadExposureStore } from './exposure-store';
import { remoteHostsForThread } from './remote-hosts';
import type { ThreadSearchStatus } from './session-web';

/** What preparing a thread's web input needs from the run it belongs to. */
export interface PrepareThreadWebInput {
  /** The ASSIGN's thread block: its kind, its optional `web` and the repositories a PROJECT thread reads. */
  readonly thread: ThreadAssign;
  /** The directory the session opens on: a REPO worktree (read for its remotes) or a PROJECT scratch directory. */
  readonly worktree: string;
  /** The thread's stored exposure, over the runner's home directory. */
  readonly store: ThreadExposureStore;
  readonly git: Git;
  /** An operator log line (`deps.log.warn`), never a job-log line: these are the runner's own observations. */
  readonly warn: (message: string) => void;
}

/**
 * US-010: the web input a native session opens with, or `undefined` when the thread has nothing to expose.
 *
 * The stored exposure is read first, so a thread whose project turned web off after it was exposed still opens with
 * the guard and the proxied sandbox (US-009's native options key off `input.web`, not off the ASSIGN's `web` block).
 * Remote hosts come from `remoteHostsForThread`: a REPO thread's own git remotes, a PROJECT thread's repository
 * clone hosts. A git that cannot answer is one operator warning and no hosts, and the session opens regardless.
 */
export async function prepareThreadWeb(input: PrepareThreadWebInput): Promise<ThreadWebInput | undefined> {
  const { thread, worktree, store, git, warn } = input;
  const snapshot = await store.load(thread.threadId);
  const remoteHosts = await remoteHostsForThread(thread, worktree, git, warn);
  // A thread with no `web` block and no exposure to remember has nothing for nax-agent: the open carries no web input
  // at all, so its backend options stay exactly as they are without this feature.
  const exposed = snapshot !== undefined && snapshot.exposedAt !== null;
  if (thread.web === undefined && !exposed) return undefined;
  return { remoteHosts, ...(snapshot === undefined ? {} : { snapshot }) };
}

/** What a session `open` resolved once nax-agent gave it web pieces: the session's exposure and the search status. */
export interface ThreadWebOpened {
  /** The exposure the session's web tools share; a snapshot of it is what a thread persists. */
  readonly exposure: WebExposure;
  /** `on` with a working backend, `no_key` without a key for the assigned one, `off` with none configured. */
  readonly search: ThreadSearchStatus;
}

/** One run's hold on a web session's exposure: what it records into that exposure and how it lets go of it. */
export interface TrackedThreadWeb {
  /** Records the URLs a message's text carries. Only message text is recorded, never model output or tool results. */
  recordMessage(text: string): void;
  /** Unsubscribes and flushes what was queued; a change after it writes nothing. Awaited when the session closes. */
  stop(): Promise<void>;
}

export interface TrackThreadWebInput {
  /** The thread whose transcript directory holds the exposure file. */
  readonly threadId: string;
  /** The backend the ASSIGN configured for search; it names the provider the missing-key warning is about. */
  readonly backend: ThreadWebSearchBackend | undefined;
  /** What the open resolved. */
  readonly web: ThreadWebOpened;
  readonly store: ThreadExposureStore;
  /** A job-log line (`events.lifecycle('warn', ...)`): this one is for the person in the thread, not only the operator. */
  readonly warn: (message: string) => void;
}

/**
 * The one line a thread without a search key is told.
 *
 * `no_key` can only come from a backend that needs a key (`searxng` is keyless, and a thread with no `web` block is
 * never selected at all), so the backend is there whenever nax-agent reports one. A report that carries no name
 * writes nothing rather than a warning that names nothing.
 */
function missingSearchKeyWarning(backend: ThreadWebSearchBackend): string {
  return `web search off: add a "${backend}" key to the koda vault for this project`;
}

/**
 * US-011: keep one opened session's exposure, persist every change of it beside the thread's transcript, and record the
 * URLs a message text carries before the turn that sends it.
 *
 * The exposure outlives turns but not the session: `stop()` is what the run awaits when the session closes, so a
 * change after the close is no longer written. Nothing here decides what is seen — the URLs of a message are the only
 * ones this adds, and nax-agent's own web tools mark the session exposed.
 */
export function trackThreadWeb(input: TrackThreadWebInput): TrackedThreadWeb {
  const { threadId, backend, web, store, warn } = input;
  const persistence = store.persist(threadId, web.exposure);
  // One warning per session: the thread runs fetch-only, and the person is told once why search is missing.
  if (web.search === 'no_key' && backend !== undefined) warn(missingSearchKeyWarning(backend));
  return {
    recordMessage: (text: string): void => { web.exposure.recordUrls(extractWebUrls(text)); },
    stop: () => persistence.stop(),
  };
}

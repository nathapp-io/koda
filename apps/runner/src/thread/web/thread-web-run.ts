import type { ThreadAssign } from '@nathapp/fleet-protocol';
import type { Git } from '../../executor/git';
import type { ThreadWebInput } from '../session-factory';
import type { ThreadExposureStore } from './exposure-store';
import { remoteHostsForThread } from './remote-hosts';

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

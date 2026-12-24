import { isThreadMockPath, threadMockPath } from '@nathapp/fleet-protocol';
import { GitError, type Git, type GitOptions } from '../../executor/git';

/** The line every thread publish ends its commit message with (`thread-publish.ts`). A squash merge can hold several. */
const THREAD_LINE = /^\s*Koda-Thread: (\S+)\s*$/gm;
/** How many `git log` processes read the owners at once: a publish holds the repository meanwhile. */
const LOOKUPS_AT_ONCE = 8;

/** The feature's committed mocks that are not this thread's to change. */
export interface OtherMocks {
  readonly paths: readonly string[];
  /** Those of `paths` that a commit of the agent's own changed: putting them back is part of the publish. */
  readonly changed: readonly string[];
  /** Puts `paths` back as they were, so an agent's change to one is not published. */
  restore(): Promise<void>;
}

/** Finds the mocks of others, leaving out the paths in `mine`, which the publish writes itself. */
export type FindOtherMocks = (mine: ReadonlySet<string>, signal?: AbortSignal) => Promise<OtherMocks>;

const NONE: OtherMocks = { paths: [], changed: [], restore: async () => undefined };

const threadsOf = (message: string): ReadonlySet<string> => new Set([...message.matchAll(THREAD_LINE)].map((match) => match[1]));

/**
 * Whose a mock file is, read from the commit that last touched it. A file with no thread in that commit (a person's
 * commit, a merge that dropped the message) is somebody else's: left over is easier to notice than gone.
 *
 * Only history the agent did not write counts: its own commits, which carry no thread line and are on no remote, are
 * skipped, and with them the files and the changes they brought.
 */
export function otherThreadsMocks(git: Git, options: GitOptions, feature: string, threadId: string): FindOtherMocks {
  const directory = threadMockPath(feature, 'x').split('/').slice(0, -1).join('/');
  const literal = (path: string): string => `:(literal)${path}`;
  const read = async (args: readonly string[]): Promise<string> => {
    const result = await git.run(args, options);
    if (result.code !== 0) throw new GitError(args, result);
    return result.stdout;
  };
  const mocksIn = (listed: string): string[] => listed.split('\0').filter((path) => isThreadMockPath(path, feature));

  /** The newest commit up to `HEAD` that a publish made or a remote has; null when there is none. */
  const trustedCommit = async (): Promise<string | null> => {
    const log = await read(['log', '-z', '--first-parent', '--format=%H %P%n%B', 'HEAD', '--not', '--remotes=origin']);
    let next = (await read(['rev-parse', 'HEAD'])).trim();
    for (const entry of log.split('\0').filter((text) => text !== '')) {
      const [hashes, ...message] = entry.split('\n');
      const [sha, parent] = hashes.split(' ');
      if (threadsOf(message.join('\n')).size > 0) return sha;
      if (!parent) return null;
      next = parent;
    }
    return next;
  };
  const isOwn = async (from: string, path: string): Promise<boolean> => {
    const threads = threadsOf(await read(['log', '-1', '--format=%B', from, '--', literal(path)]));
    return threads.size === 1 && threads.has(threadId);
  };

  return async (mine, signal) => {
    const from = await trustedCommit();
    if (from === null) return NONE;
    const candidates = mocksIn(await read(['ls-tree', '-z', '--name-only', from, `${directory}/`])).filter((path) => !mine.has(path));
    const paths: string[] = [];
    for (let start = 0; start < candidates.length; start += LOOKUPS_AT_ONCE) {
      signal?.throwIfAborted();
      const batch = candidates.slice(start, start + LOOKUPS_AT_ONCE);
      const own = await Promise.all(batch.map((path) => isOwn(from, path)));
      paths.push(...batch.filter((_path, index) => !own[index]));
    }
    if (paths.length === 0) return NONE;
    const differing = new Set(mocksIn(await read(['diff', '-z', '--no-renames', '--name-only', from, 'HEAD', '--', literal(directory)])));
    return {
      paths,
      changed: paths.filter((path) => differing.has(path)),
      restore: async () => { await read(['checkout', '-q', from, '--', ...paths.map(literal)]); },
    };
  };
}

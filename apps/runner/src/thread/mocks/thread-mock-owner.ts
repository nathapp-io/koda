import { isThreadMockPath, threadMockPath } from '@nathapp/fleet-protocol';
import { GitError, type Git, type GitOptions } from '../../executor/git';

/** The line every thread publish ends its commit message with (`thread-publish.ts`). A squash merge can hold several. */
const THREAD_LINE = /^\s*Koda-Thread: (\S+)\s*$/gm;

/** The committed mock files of a feature that are not this thread's to remove, and the way to put them back. */
export interface CommittedMocks {
  /** The paths of `HEAD`, without those in `mine`, whose last commit does not say it is this thread's alone. */
  others(mine: ReadonlySet<string>): Promise<string[]>;
  /** Puts the files back as `HEAD` has them, so an agent's change to one is not published. */
  restore(paths: readonly string[]): Promise<void>;
}

/**
 * Whose a mock file is, read from the commit that last touched it. A file with no thread in that commit (a person's
 * commit, a merge that dropped the message) is somebody else's: left over is easier to notice than gone.
 */
export function committedMocks(git: Git, options: GitOptions, feature: string, threadId: string): CommittedMocks {
  const literal = (path: string): string => `:(literal)${path}`;
  const read = async (args: readonly string[]): Promise<string> => {
    const result = await git.run(args, options);
    if (result.code !== 0) throw new GitError(args, result);
    return result.stdout;
  };
  const isOwn = async (path: string): Promise<boolean> => {
    const message = await read(['log', '-1', '--format=%B', 'HEAD', '--', literal(path)]);
    const threads = new Set([...message.matchAll(THREAD_LINE)].map((match) => match[1]));
    return threads.size === 1 && threads.has(threadId);
  };
  return {
    async others(mine) {
      const directory = threadMockPath(feature, 'x').split('/').slice(0, -1).join('/');
      const listed = await read(['ls-tree', '-z', '--name-only', 'HEAD', `${directory}/`]);
      const candidates = listed.split('\0').filter((path) => isThreadMockPath(path, feature) && !mine.has(path));
      const found: string[] = [];
      for (const path of candidates) if (!await isOwn(path)) found.push(path);
      return found;
    },
    async restore(paths) {
      if (paths.length === 0) return;
      await read(['-c', 'core.hooksPath=/dev/null', 'checkout', '-q', 'HEAD', '--', ...paths.map(literal)]);
    },
  };
}

import { isThreadMockPath, threadMockPath } from '@nathapp/fleet-protocol';
import { GitError, type Git, type GitOptions } from '../../executor/git';

/** The line every thread publish ends its commit message with (`thread-publish.ts`). A squash merge can hold several. */
const THREAD_LINE = /^\s*Koda-Thread: (\S+)\s*$/gm;

/** The feature's committed mocks that are not this thread's to change. */
export interface OtherMocks {
  readonly paths: readonly string[];
  /** Those of `paths` that a commit of the agent's own changed: putting them back is part of the publish. */
  readonly changed: readonly string[];
  /** Puts `paths` back as they were, so an agent's change to one is not published. */
  restore(): Promise<void>;
}

/** Finds the mocks of others, leaving out the paths in `mine`, which the publish writes itself. */
export type FindOtherMocks = (mine: ReadonlySet<string>) => Promise<OtherMocks>;

/** What one commit did to one file. */
interface Touch { readonly sha: string; readonly status: string; readonly threads: ReadonlySet<string>; readonly agent: boolean }

const threadsOf = (message: string): ReadonlySet<string> => new Set([...message.matchAll(THREAD_LINE)].map((match) => match[1]));

/** `git log -z --name-status` in the format below, as what each commit did to each file, newest first. */
function touchesByPath(log: string, local: ReadonlySet<string>): Map<string, Touch[]> {
  const byPath = new Map<string, Touch[]>();
  for (const entry of log.split('\x1e').slice(1)) {
    const [sha, message, listed = ''] = entry.split('\x1f');
    const threads = threadsOf(message);
    const fields = listed.split('\0').map((field) => field.replace(/^\n/, '')).filter((field) => field !== '');
    for (let at = 0; at + 1 < fields.length; at += 2) {
      const touch = { sha, status: fields[at], threads, agent: threads.size === 0 && local.has(sha) };
      byPath.set(fields[at + 1], [...byPath.get(fields[at + 1]) ?? [], touch]);
    }
  }
  return byPath;
}

/**
 * Whose a mock file is, read from the commits that made it what it is since it was last added. It is this thread's
 * when each of them names this thread alone. One with no thread (a person's commit, a merge that dropped the message)
 * makes it somebody else's: left over is easier to notice than gone.
 *
 * The agent's own commits, which carry no thread line and are on no remote, count for nothing: a file only they added
 * is nobody's, and one they changed goes back to the version before. This keeps an accident out of a publish. It is no
 * defence against an agent that forges the line; one with that access can put any code in the publish as it is.
 */
export function otherThreadsMocks(git: Git, options: GitOptions, feature: string, threadId: string): FindOtherMocks {
  const directory = threadMockPath(feature, 'x').split('/').slice(0, -1).join('/');
  const literal = (path: string): string => `:(literal)${path}`;
  const read = async (args: readonly string[]): Promise<string> => {
    const result = await git.run(args, options);
    if (result.code !== 0) throw new GitError(args, result);
    return result.stdout;
  };

  return async (mine) => {
    const local = new Set((await read(['rev-list', 'HEAD', '--not', '--remotes=origin'])).split('\n'));
    const log = await read(['log', '-z', '--no-renames', '--name-status', '--format=%x1e%H%x1f%B%x1f', 'HEAD', '--', literal(directory)]);
    const paths: string[] = [];
    const changed: string[] = [];
    const versions = new Map<string, string[]>();
    for (const [path, touches] of touchesByPath(log, local)) {
      if (!isThreadMockPath(path, feature) || mine.has(path)) continue;
      const known = touches.filter((touch) => !touch.agent);
      const [newest] = known;
      if (newest === undefined || newest.status === 'D') continue;
      const added = known.findIndex((touch) => touch.status === 'A');
      const since = added === -1 ? known : known.slice(0, added + 1);
      if (since.every(({ threads }) => threads.size === 1 && threads.has(threadId))) continue;
      paths.push(path);
      if (touches[0] !== newest) changed.push(path);
      versions.set(newest.sha, [...versions.get(newest.sha) ?? [], path]);
    }
    return {
      paths,
      changed,
      restore: async () => {
        for (const [sha, files] of versions) await read(['checkout', '-q', sha, '--', ...files.map(literal)]);
      },
    };
  };
}

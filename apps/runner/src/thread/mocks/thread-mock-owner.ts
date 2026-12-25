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

  const mocksAt = async (commit: string): Promise<ReadonlySet<string>> => {
    const listed = await read(['ls-tree', '-z', '--name-only', commit, `${directory}/`]);
    return new Set(listed.split('\0').filter((path) => isThreadMockPath(path, feature)));
  };

  return async (mine) => {
    const local = new Set((await read(['rev-list', 'HEAD', '--not', '--remotes=origin'])).split('\n'));
    const log = await read(['log', '-z', '--no-renames', '--name-status', '--format=%x1e%H%x1f%B%x1f', 'HEAD', '--', literal(directory)]);
    const byPath = touchesByPath(log, local);
    // By where each file is put back from: `HEAD`, or the commit before the agent's newest changes to it. Not the commit
    // that last touched it, because the log leaves out what a merge settled.
    const sources = new Map<string, string[]>();
    for (const path of new Set([...await mocksAt('HEAD'), ...byPath.keys()])) {
      if (!isThreadMockPath(path, feature) || mine.has(path)) continue;
      const touches = byPath.get(path) ?? [];
      const known = touches.filter((touch) => !touch.agent);
      const added = known.findIndex((touch) => touch.status === 'A');
      const since = added === -1 ? known : known.slice(0, added + 1);
      if (since.length > 0 && since.every(({ threads }) => threads.size === 1 && threads.has(threadId))) continue;
      const agents = touches.findIndex((touch) => !touch.agent);
      // Everything done to it was the agent's: nobody's file.
      if (touches.length > 0 && agents === -1) continue;
      const source = agents > 0 ? `${touches[agents - 1].sha}^` : 'HEAD';
      sources.set(source, [...sources.get(source) ?? [], path]);
    }
    const versions: { source: string; files: string[] }[] = [];
    for (const [source, files] of sources) {
      // A file that was already gone there stays gone; one the agent alone brought back is then nobody's.
      const there = await mocksAt(source);
      const kept = files.filter((path) => there.has(path));
      if (kept.length > 0) versions.push({ source, files: kept });
    }
    return {
      paths: versions.flatMap(({ files }) => files),
      changed: versions.filter(({ source }) => source !== 'HEAD').flatMap(({ files }) => files),
      restore: async () => {
        for (const { source, files } of versions) await read(['checkout', '-q', source, '--', ...files.map(literal)]);
      },
    };
  };
}

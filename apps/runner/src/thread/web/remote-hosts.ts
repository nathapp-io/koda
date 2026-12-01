import type { ProjectRepoAssign, ThreadAssign } from '@nathapp/fleet-protocol';
import { gitRemoteHostsOf, remoteUrlHost } from '@nathapp/nax-agent/web';
import { errorMessage } from '../../errors';
import type { Git } from '../../executor/git';

/**
 * The hosts a thread's session may reach without an extra approval: the git hosts its work comes from.
 *
 * - `REPO`: the hosts of the worktree's remotes, read with `git remote -v` and parsed by nax-agent.
 * - `PROJECT`: the hosts of the project repositories it was given (no checkout, so nothing to ask git).
 * - `WORKSPACE`: none — a personal thread has no repository behind it.
 *
 * nax-agent parses the text (one spelling of a remote's host, `(fetch)`/`(push)` deduped), so koda adds no parsing
 * rules of its own. A failed `git remote -v` is one warning and no hosts: the session still opens, on nax-agent's
 * default exposed list.
 */
export async function remoteHostsForThread(
  thread: ThreadAssign,
  worktree: string,
  git: Git,
  onWarn: (message: string) => void,
): Promise<readonly string[]> {
  const kind = thread.kind ?? 'REPO';
  if (kind === 'WORKSPACE') return [];
  if (kind === 'PROJECT') return hostsOf(thread.projectRepos ?? []);
  try {
    return gitRemoteHostsOf(await git.ok(['remote', '-v'], { cwd: worktree }));
  } catch (error) {
    onWarn(`web: cannot read the git remotes of ${worktree}: ${errorMessage(error)}`);
    return [];
  }
}

/** Each repository's clone host, nulls (a `file://` clone URL names none) dropped, first-seen order. */
function hostsOf(repos: readonly ProjectRepoAssign[]): readonly string[] {
  const hosts: string[] = [];
  for (const repo of repos) {
    const host = remoteUrlHost(repo.cloneUrl);
    if (host !== null && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

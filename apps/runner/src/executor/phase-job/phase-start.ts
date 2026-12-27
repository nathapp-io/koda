import { rm } from 'node:fs/promises';
import type { GitIdentity } from '@nathapp/fleet-protocol';
import { workTreeTree } from './final-tree';
import { copyExcludes, fetchRemote, openMirror, readMirror, runMirror, takeFromClone, type Mirror, type RemoteInput } from './phase-mirror';
import { NO_REPLACE, linksOnTheWay } from './protected-paths';

export const BEHIND_A_LINK = 'protected path behind a link';
export const CLONE_MISMATCH = 'checkout: clone does not match the repository';

export interface PhaseStartInput extends RemoteInput {
  readonly startSha: string;
  readonly defaultSha: string;
  readonly identity: GitIdentity;
  readonly patterns: readonly string[];
}

const isAncestor = async (mirror: Mirror, commit: string, of: string): Promise<boolean> =>
  (await runMirror(mirror, ['merge-base', '--is-ancestor', commit, of])).code === 0;

const fromRemote = async (mirror: Mirror, commit: string): Promise<boolean> =>
  await isAncestor(mirror, commit, 'refs/remote/default')
  || ((await runMirror(mirror, ['rev-parse', '-q', '--verify', 'refs/remote/mission'])).code === 0 && isAncestor(mirror, commit, 'refs/remote/mission'));

/** The tree the mirror's own objects merge to, or null on a conflict. */
async function mergedTree(mirror: Mirror, ours: string, theirs: string, { name, email }: GitIdentity): Promise<string | null> {
  // Beside the mirror, where no sandboxed command of another job can write.
  const dir = `${mirror.dir}.merge`;
  const clear = async (): Promise<void> => {
    await rm(dir, { recursive: true, force: true });
    await mirror.git.ok(['worktree', 'prune'], { cwd: mirror.dir });
  };
  await clear();
  try {
    // Only trees are compared: large files need not be there, and nothing here could ask for them.
    await mirror.git.ok(['worktree', 'add', '-q', '--detach', dir, ours], { cwd: mirror.dir, env: { ...NO_REPLACE, GIT_LFS_SKIP_SMUDGE: '1' } });
    const env = { ...NO_REPLACE, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
    const merged = await mirror.git.run(['merge', '--no-commit', '--no-ff', '-q', theirs], { cwd: dir, env });
    return merged.code === 0 ? (await mirror.git.ok(['write-tree'], { cwd: dir, env: NO_REPLACE })).trim() : null;
  } finally {
    await clear();
  }
}

/**
 * The clone made the start commit, from objects an earlier job could have written. It is accepted when it is a commit
 * of the remote, or the merge of one with the default branch that the mirror's own objects give as well.
 */
async function isGenuineStart(input: PhaseStartInput): Promise<boolean> {
  const { mirror, startSha, defaultSha, identity } = input;
  if (!await isAncestor(mirror, defaultSha, 'refs/remote/default')) return false;
  if (await fromRemote(mirror, startSha)) return true;
  const [, ours, theirs, ...more] = (await readMirror(mirror, ['rev-list', '--parents', '-n', '1', startSha])).split(' ');
  if (ours === undefined || theirs !== defaultSha || more.length > 0 || !await fromRemote(mirror, ours)) return false;
  return await mergedTree(mirror, ours, theirs, identity) === await readMirror(mirror, ['rev-parse', `${startSha}^{tree}`]);
}

/**
 * Before the agent: the mirror gets the branches from the remote and the start commit from the clone, and the clone's
 * work tree must hold that commit. Null, or why the phase cannot run.
 */
export async function preparePhaseStart(input: PhaseStartInput): Promise<string | null> {
  const { mirror, startSha, defaultSha, patterns } = input;
  await openMirror(mirror);
  await fetchRemote(input);
  await copyExcludes(mirror);
  await takeFromClone(mirror, startSha, 'start');
  await takeFromClone(mirror, defaultSha, 'default-start');
  if ((await linksOnTheWay({ git: mirror.git, repoDir: mirror.dir, commit: startSha, patterns })).length > 0) return BEHIND_A_LINK;
  if (!await isGenuineStart(input)) return CLONE_MISMATCH;
  const held = await workTreeTree(mirror, startSha, startSha);
  return held.ok && held.tree === await readMirror(mirror, ['rev-parse', `${startSha}^{tree}`]) ? null : CLONE_MISMATCH;
}

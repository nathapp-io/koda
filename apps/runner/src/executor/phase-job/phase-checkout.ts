import type { AssignPayload } from '@nathapp/fleet-protocol';
import { validateBranchName } from '../branch';
import { GitError, type Git } from '../git';
import { resolveRef } from '../refs';
import { removeUntrackedProtected } from './protected-paths';

export type PhaseCheckout =
  | { ok: true; startSha: string; defaultSha: string; mergeConflict: boolean }
  | { ok: false; reason: string };

export interface PhaseCheckoutInput {
  readonly git: Git;
  readonly repoDir: string;
  readonly assign: AssignPayload;
}

const BRANCH_PREFIX = 'mission/';
export const MISSION_NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const INVALID_BRANCH: PhaseCheckout = { ok: false, reason: 'checkout: invalid branchName' };

/** The assigned branch when it is exactly `mission/<missionName>` and git accepts it, else null. */
async function missionBranch({ git, repoDir, assign }: PhaseCheckoutInput): Promise<string | null> {
  const phase = assign.phase;
  if (phase === undefined || !MISSION_NAME_RE.test(phase.missionName) || phase.branch !== `${BRANCH_PREFIX}${phase.missionName}`) return null;
  return (await validateBranchName(git, repoDir, phase.branch, assign.repo.defaultBranch)) ? phase.branch : null;
}

const head = async (git: Git, repoDir: string): Promise<string> => (await git.ok(['rev-parse', 'HEAD'], { cwd: repoDir })).trim();

/** Merges the default branch into the checked-out mission branch; true when it conflicted and was undone. */
async function mergeDefault(input: PhaseCheckoutInput, branch: string, defaultSha: string): Promise<boolean> {
  const { git, repoDir, assign } = input;
  const { name, email } = assign.gitIdentity;
  const args = [
    '-c', `user.name=${name}`, '-c', `user.email=${email}`, '-c', 'commit.gpgsign=false',
    'merge', '--ff', '--no-edit', '--no-verify', '-q', '-m', `chore: merge ${assign.repo.defaultBranch} into ${branch}`, defaultSha,
  ];
  const result = await git.run(args, {
    cwd: repoDir,
    // GIT_AUTHOR_*/GIT_COMMITTER_* env outrank `-c user.*`, so the job identity is repeated as env (D69).
    env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email },
  });
  if (result.code === 0) return false;
  const unmerged = await git.ok(['ls-files', '--unmerged'], { cwd: repoDir });
  if (unmerged.trim() === '') throw new GitError(args, result);
  await git.ok(['merge', '--abort'], { cwd: repoDir });
  return true;
}

/**
 * Missions design §4 steps 1-2. Every accepted phase is pushed, so `origin/mission/<name>` wins over whatever the
 * clone's local branch holds; without it the branch is cut from the default branch.
 */
export async function preparePhaseCheckout(input: PhaseCheckoutInput): Promise<PhaseCheckout> {
  const { git, repoDir, assign } = input;
  const branch = await missionBranch(input);
  if (branch === null) return INVALID_BRANCH;
  const base = await resolveRef(git, repoDir, assign.repo.defaultBranch);
  if (!base.ok || base.kind !== 'remote-branch') return { ok: false, reason: 'checkout: ref not found' };
  const origin = `refs/remotes/origin/${branch}`;
  const pushed = (await git.run(['show-ref', '--verify', '--quiet', origin], { cwd: repoDir })).code === 0;
  await git.ok(['checkout', '--no-track', '-B', branch, pushed ? origin : base.sha], { cwd: repoDir });
  // What the previous HEAD ignored is untracked here, and the agent would commit it. No `-x`, as in cleanWorkspace.
  await git.ok(['clean', '-ffd'], { cwd: repoDir });
  // An ignored file that a protected pattern matches would be read by the gates and reported as the agent's.
  await removeUntrackedProtected({ git, repoDir, patterns: assign.phase?.protectedPaths ?? [] });
  const mergeConflict = await mergeDefault(input, branch, base.sha);
  return { ok: true, startSha: await head(git, repoDir), defaultSha: base.sha, mergeConflict };
}

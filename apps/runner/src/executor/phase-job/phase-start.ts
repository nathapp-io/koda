import { dirname } from 'node:path';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import type { Git } from '../git';
import { assertCloneUrl } from '../workspace';
import { readGitSettings } from './git-settings';
import { recordUnchanged } from './final-tree';
import { fillClone, makeCloneFolder, phaseTrashDir, sweepPhaseClones } from './phase-clone';
import { MISSION_NAME_RE, preparePhaseCheckout } from './phase-checkout';
import { copyExcludes, fetchRemote, openMirror, takeFromClone, type Mirror } from './phase-mirror';
import { writePhaseState } from './phase-state';
import { linksOnTheWay } from './protected-paths';

export const BEHIND_A_LINK = 'protected path behind a link';

export interface PhaseWorkInput {
  readonly git: Git;
  readonly assign: AssignPayload;
  readonly workspaceRoot: string;
  readonly mirrorDir: string;
  /** Gets the phase state: what the phase started from. */
  readonly jobDir: string;
  /** The jobs live in the journal, whose clones the sweep before this one leaves. */
  readonly liveJobIds?: ReadonlySet<string>;
  readonly credentialHelper: string | null;
  readonly allowLocalCloneUrls: boolean;
  readonly warn: (message: string) => void;
}

export type PhaseWork = { ok: true; branch: string } | { ok: false; reason: string };

/**
 * Missions §4 steps 1-2: the mirror gets the branches from the remote, a clone of this job's own is made from the
 * mirror, the default branch is merged there, and the mirror gets that start commit back. All of it is on disk before
 * any agent runs.
 */
export async function preparePhaseWork(input: PhaseWorkInput): Promise<PhaseWork> {
  const { git, assign, workspaceRoot, mirrorDir, jobDir, liveJobIds, credentialHelper, allowLocalCloneUrls, warn } = input;
  const { repo, gitIdentity, phase } = assign;
  assertCloneUrl(repo.cloneUrl, { allowLocalCloneUrls });
  // Before the name reaches a refspec; git's own check of it follows in the clone.
  if (phase === undefined || !MISSION_NAME_RE.test(phase.missionName) || phase.branch !== `mission/${phase.missionName}`) {
    return { ok: false, reason: 'checkout: invalid branchName' };
  }
  const trashDir = phaseTrashDir(dirname(mirrorDir));
  if (liveJobIds !== undefined) await sweepPhaseClones(workspaceRoot, liveJobIds, trashDir, warn);
  const repoDir = await makeCloneFolder(workspaceRoot, assign.jobId, trashDir, warn);
  const mirror: Mirror = { git, dir: mirrorDir, repoDir };
  const branches = { defaultBranch: repo.defaultBranch, branch: phase.branch };
  await openMirror(mirror);
  if (!await fetchRemote({ mirror, ...branches, cloneUrl: repo.cloneUrl, credentialHelper, allowLocalCloneUrls })) {
    return { ok: false, reason: 'checkout: ref not found' };
  }
  await fillClone({ git, mirror, ...branches, cloneUrl: repo.cloneUrl, identity: gitIdentity, credentialHelper });
  const checkout = await preparePhaseCheckout({ git, repoDir, assign, credentialHelper });
  if (!checkout.ok) return checkout;
  const { startSha, defaultSha, mergeConflict } = checkout;
  await copyExcludes(mirror);
  await takeFromClone(mirror, startSha, 'start');
  const patterns = phase.protectedPaths;
  if ((await linksOnTheWay({ git, repoDir: mirrorDir, commit: startSha, patterns })).length > 0) return { ok: false, reason: BEHIND_A_LINK };
  const unchanged = await recordUnchanged(mirror, startSha, patterns);
  await writePhaseState(jobDir, { startSha, defaultSha, mergeConflict, unchanged, ...await readGitSettings(repoDir) });
  return { ok: true, branch: phase.branch };
}

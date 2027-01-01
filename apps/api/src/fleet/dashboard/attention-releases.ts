import type { UndeployedRelease, UnreleasedWork } from '../release-watch/release-watch.domain';
import type { AttentionItem } from './dashboard.types';

/** US-008: the two lists one scope's release-watch read answered. */
export interface ReleaseWatchInput {
  unreleased: readonly UnreleasedWork[];
  undeployed: readonly UndeployedRelease[];
}

/** US-008: where GitHub compares a release with the branch it was cut from, both parts encoded. */
export function compareUrl(owner: string, name: string, tag: string, branch: string): string {
  return `https://github.com/${owner}/${name}/compare/${encodeURIComponent(tag)}...${encodeURIComponent(branch)}`;
}

/**
 * US-008: one warning item for each repository whose work has waited its `releaseWatchDays` for a
 * release. The reader already narrowed the rows to the scope and ordered them oldest first, so the
 * items keep the order they were given them.
 */
export function workUnreleasedItems(work: readonly UnreleasedWork[]): AttentionItem[] {
  return work.map((one): AttentionItem => ({
    key: `work_unreleased:${one.repoId}`,
    kind: 'work_unreleased',
    severity: 'warning',
    subjectType: 'repo',
    subjectId: one.repoId,
    subjectName: `${one.owner}/${one.name}`,
    projectSlug: one.projectSlug,
    since: one.oldestUnreleasedAt.toISOString(),
    release: {
      tag: one.tag,
      commits: one.commits,
      url: compareUrl(one.owner, one.name, one.tag, one.defaultBranch),
    },
  }));
}

/**
 * US-008: one warning item for each environment that is behind or whose version was not read. The
 * address of an environment is in no item: the page and the CLI link the repository's release instead.
 */
export function releaseUndeployedItems(environments: readonly UndeployedRelease[]): AttentionItem[] {
  return environments.map((one): AttentionItem => ({
    key: `release_undeployed:${one.environmentId}`,
    kind: 'release_undeployed',
    severity: 'warning',
    subjectType: 'environment',
    subjectId: one.environmentId,
    subjectName: `${one.environmentName} of ${one.owner}/${one.name}`,
    projectSlug: one.projectSlug,
    since: one.since.toISOString(),
    environment: { state: one.state, version: one.version, tag: one.tag },
  }));
}

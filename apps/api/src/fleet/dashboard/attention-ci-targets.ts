import { CI_SYNC_TEMPORARY_GRACE_MS, isTemporary, type CiFailedTarget } from '../ci-sync/ci-target.domain';
import type { AttentionItem, DashboardScope } from './dashboard.types';

const REPOS_SHOWN = 3;

const hasLasted = ({ failure, failingSince }: CiFailedTarget, now: Date): boolean =>
  !isTemporary(failure)
  || (failingSince !== null && now.getTime() - failingSince.getTime() >= CI_SYNC_TEMPORARY_GRACE_MS);

/** A project sees its own secrets, and the copies left behind in its repos; never a GLOBAL secret. */
const isVisible = (target: CiFailedTarget, scope: DashboardScope): boolean => {
  if (scope.kind === 'global') return true;
  if (target.repoProjectId !== scope.projectId) return false;
  return target.secretId === null ? !target.globalSecret : target.secretProjectId === scope.projectId;
};

/** A secret of a deleted project can no longer be opened; a GLOBAL one can, and its target removed. */
const isReachable = ({ failure, globalSecret }: CiFailedTarget): boolean =>
  failure !== 'project_deleted' || globalSecret;

/** The repository's query selects by the same rule, so that its limit counts only these. */
export const isReported = (target: CiFailedTarget, scope: DashboardScope, now: Date): boolean =>
  isReachable(target) && isVisible(target, scope) && hasLasted(target, now);

const time = (target: CiFailedTarget): number => target.failingSince?.getTime() ?? Number.MAX_SAFE_INTEGER;

/** The item of one secret, or of one copy whose secret is gone; `targets` is oldest first and not empty. */
function itemOf(targets: readonly [CiFailedTarget, ...CiFailedTarget[]]): AttentionItem {
  const [oldest] = targets;
  const orphan = oldest.secretId === null;
  const subjectId = oldest.secretId ?? oldest.id;
  return {
    key: `ci_sync_failed:${subjectId}`, kind: 'ci_sync_failed', severity: 'error',
    subjectType: orphan ? 'ci_target' : 'secret', subjectId,
    subjectName: oldest.secretName ?? oldest.targetName,
    projectSlug: orphan ? oldest.repoProjectSlug : oldest.secretProjectSlug,
    since: oldest.failingSince?.toISOString() ?? null,
    failure: oldest.failure,
    failedTargets: targets.length,
    repos: [...new Set(targets.map((target) => target.repo))].slice(0, REPOS_SHOWN),
  };
}

/** One item per secret with a failed copy, and one per copy that outlived its secret. */
export function ciSyncFailureItems(
  targets: readonly CiFailedTarget[],
  scope: DashboardScope,
  now: Date,
): AttentionItem[] {
  const groups = new Map<string, [CiFailedTarget, ...CiFailedTarget[]]>();
  const shown = targets.filter((target) => isReported(target, scope, now));
  for (const target of [...shown].sort((a, b) => time(a) - time(b) || a.id.localeCompare(b.id))) {
    const key = target.secretId ?? target.id;
    const group = groups.get(key);
    groups.set(key, group ? [...group, target] : [target]);
  }
  return [...groups.values()].map(itemOf);
}

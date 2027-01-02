import type { AttentionItem, JobLeftover } from './dashboard.types';

/** operator-leftovers US-010: how many leftover entries one attention read asks for. */
export const LEFTOVER_ITEMS_MAX = 200;

/**
 * operator-leftovers US-010: how long after a job's end its leftovers are reported. A normal end can take a
 * moment, so a job that ended less than this ago may still be tidying up and is not reported yet.
 */
export const LEFTOVER_SETTLE_SEC = 120;

/**
 * US-010: one warning item for each finished job whose leftover processes a runner reported. The reader
 * already narrowed the entries to the scope and ordered them oldest first, so the items keep that order.
 */
export function leftoverItems(leftovers: readonly JobLeftover[]): AttentionItem[] {
  return leftovers.map((one): AttentionItem => ({
    key: `job_leftover:${one.runnerId}:${one.jobId}`,
    kind: 'job_leftover',
    severity: 'warning',
    subjectType: 'job',
    subjectId: one.jobId,
    subjectName: one.feature,
    projectSlug: one.projectSlug,
    since: one.finishedAt.toISOString(),
    runnerId: one.runnerId,
    runnerName: one.runnerName,
    leftover: { processes: one.processes, programs: [...one.programs] },
  }));
}

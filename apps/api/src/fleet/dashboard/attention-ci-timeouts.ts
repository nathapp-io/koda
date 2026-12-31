import type { CiTimeout } from '../ci-runs/ci-run.domain';
import type { AttentionItem, CiRunAttentionState, Severity } from './dashboard.types';

/**
 * US-006: what a run that ran out of time is doing now. Its first attempt is the timeout itself; a later
 * attempt that is still running is a rerun in flight; every other later attempt ended and failed again.
 */
const stateOf = (timeout: CiTimeout): CiRunAttentionState => {
  if (timeout.attempt <= 1) return 'timed_out';
  return timeout.status === 'completed' ? 'failed_again' : 'rerunning';
};

/** A rerun that ended badly again is an error; a timeout nobody has acted on yet is a warning. */
const severityOf = (state: CiRunAttentionState): Severity => (state === 'failed_again' ? 'error' : 'warning');

/**
 * US-006: one item for each stored CI run that ran out of time. The reader already narrowed the rows to
 * the scope and ordered them oldest first, so the items keep the order they were given them.
 */
export function ciTimeoutItems(timeouts: readonly CiTimeout[]): AttentionItem[] {
  return timeouts.map((timeout): AttentionItem => {
    const state = stateOf(timeout);
    return {
      key: `ci_timed_out:${timeout.id}`,
      kind: 'ci_timed_out',
      severity: severityOf(state),
      subjectType: 'ci_run',
      subjectId: timeout.id,
      subjectName: `${timeout.workflow} on #${timeout.prNumber}`,
      projectSlug: timeout.projectSlug,
      since: timeout.endedAt.toISOString(),
      ciRun: {
        repo: timeout.repo,
        prNumber: timeout.prNumber,
        url: timeout.url,
        jobs: [...timeout.jobs],
        blockedBy: timeout.blockedBy,
        state,
      },
    };
  });
}

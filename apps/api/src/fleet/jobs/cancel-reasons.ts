/**
 * Operator actions US-004: the `cancelReason` (and `stateReason`) of a silent job the operator stopped.
 *
 * A leaf module on purpose, like `common/system-actor.ts`: `job-outcome.recorder` decides whether a job ends a
 * thread's turn by this reason, and `jobs -> job-transitions -> job-outcome -> jobs` would be a file-level cycle
 * if that recorder read a constant off the jobs service. `fleet-jobs.service` re-exports it, so callers there
 * keep finding it beside the other cancel reasons.
 */
export const OPERATOR_STOPPED_REASON = 'stopped by operator';

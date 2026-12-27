import { bookkeeping } from '../../action-context/audit-coverage';
import type { SecretLevel } from '../../config/secret-stores.config';
import type { FleetActivityService } from '../activity/fleet-activity.service';
import { responsibleUserOf } from '../common/responsible-user';
import type { FleetJobRecord, IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import { RUNNER_HELD_STATES } from '../jobs/job-state';
import type { SecretScope } from '../secrets/secret.domain';
import type { SecretIssueRecorder } from '../secrets/secret-issue.recorder';

/** What the hand-out of a secret's value to a job shares, whichever way the value is delivered. */

/** One version of a secret handed to a job. It holds no value. */
export interface HandedSecret {
  secretId: string;
  name: string;
  version: number;
  scope: SecretScope;
}

export interface HandOutRecords {
  issues: SecretIssueRecorder;
  activity: FleetActivityService;
}

/**
 * The runner as it is now, not as the sync found it. A plain read on purpose: disabling a runner locks its row and
 * then its jobs, so taking a runner lock while holding a job lock could deadlock.
 */
export async function isRunnerEnabled(repo: IFleetJobRepository, runnerId: string): Promise<boolean> {
  const [runner] = await repo.findPlacementRunners([runnerId]);
  return runner?.enabled === true;
}

/** Only a job its runner still holds, with no cancel asked for, on an enabled runner is handed a secret. */
export function isJobActive(job: FleetJobRecord, runnerEnabled: boolean): boolean {
  return (RUNNER_HELD_STATES as readonly string[]).includes(job.state) && !job.cancelRequestedAt && runnerEnabled;
}

/**
 * One row per (job, secret, version): only the first hand-out of a version records `secret.issued`. Call inside the
 * transaction that locks the job, with the secrets in name order, so two syncs recording one job cannot deadlock.
 */
export function recordSecretIssues(
  { issues, activity }: HandOutRecords,
  { runnerId, job, level }: { runnerId: string; job: FleetJobRecord; level: SecretLevel },
  secrets: readonly HandedSecret[],
): Promise<void> {
  return bookkeeping('runner.job-variable-issue', async () => {
    for (const { secretId, name, version, scope } of secrets) {
      if (!(await issues.record({ jobId: job.id, secretId, version }))) continue;
      await activity.record({
        actorType: 'RUNNER', actorId: runnerId, action: 'secret.issued', entityType: 'secret', entityId: secretId,
        jobId: job.id, projectId: job.projectId, responsibleUserId: responsibleUserOf(job),
        payload: { name, level, scope, version },
      });
    }
  });
}

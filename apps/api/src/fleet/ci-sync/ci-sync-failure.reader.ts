import { Inject, Injectable } from '@nestjs/common';
import {
  CI_FAILED_TARGETS_MAX,
  CI_SYNC_TEMPORARY_GRACE_MS,
  CI_TARGET_REPOSITORY,
  type CiFailedTarget,
  type ICiTargetRepository,
} from './ci-target.domain';

/** The failed copies a dashboard reports: one bounded read, no forge and no store call. */
@Injectable()
export class CiSyncFailureReader {
  constructor(@Inject(CI_TARGET_REPOSITORY) private readonly repository: ICiTargetRepository) {}

  /** `projectId: null` is the global dashboard. */
  failing(projectId: string | null, now: Date): Promise<CiFailedTarget[]> {
    return this.repository.listFailing({
      projectId,
      temporarySince: new Date(now.getTime() - CI_SYNC_TEMPORARY_GRACE_MS),
      limit: CI_FAILED_TARGETS_MAX,
    });
  }
}

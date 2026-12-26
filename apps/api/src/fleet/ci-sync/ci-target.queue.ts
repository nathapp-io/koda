import { Inject, Injectable } from '@nestjs/common';
import { OutboxService } from '@nathapp/nestjs-outbox';
import { CI_TARGET_REPOSITORY, type CiTarget, type ICiTargetRepository } from './ci-target.domain';

/** The outbox type of "bring this target up to date". */
export const SECRET_CI_SYNC = 'secret_ci_sync';

/** The target an event names, or null for a payload that names none. */
export function parseCiSyncPayload(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const { targetId } = payload as { targetId?: unknown };
  return typeof targetId === 'string' && targetId.length > 0 ? targetId : null;
}

/**
 * The enqueue side of CI sync. Always called inside the caller's transaction, so the events commit or roll
 * back with the change that asks for them.
 */
@Injectable()
export class CiTargetQueue {
  constructor(
    @Inject(CI_TARGET_REPOSITORY) private readonly repository: ICiTargetRepository,
    private readonly outbox: OutboxService,
  ) {}

  /** Answers how many were queued. */
  async enqueue(targets: ReadonlyArray<Pick<CiTarget, 'id' | 'repoId'>>): Promise<number> {
    let queued = 0;
    for (const { id, repoId } of targets) {
      const projectId = await this.repository.findRepoProject(repoId);
      // A repo deleted meanwhile has taken its targets with it.
      if (projectId === null) continue;
      await this.outbox.record({
        type: SECRET_CI_SYNC,
        payload: { targetId: id },
        metadata: { projectId, eventId: id },
      });
      queued += 1;
    }
    return queued;
  }
}

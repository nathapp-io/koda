import { AppException } from '@nathapp/nestjs-common';

/**
 * 422: mission merging cannot be turned on for this repository. The only reason is
 * `github app required`: missions are GitHub only and the merge is koda's App call, so a repository
 * on another forge, or a GitHub repository without an installation, cannot have it. Disabling is
 * never refused, so this exception is only raised while enabling.
 */
export class MissionMergeException extends AppException {
  constructor(readonly reason: string) {
    super(422, { reason }, 'fleet.missionMerge', 422);
  }
}

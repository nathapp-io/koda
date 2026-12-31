import { AppException } from '@nathapp/nestjs-common';

/**
 * 422: automatic CI rerun cannot be switched on for this repository. Two reasons: `github app
 * required` when the repository is not a GitHub one with an App installation (GitLab groups have
 * their own rule against automatic retries), and `the GitHub App needs the permission Actions:
 * write` when the App may not rerun a run. Switching it off is never refused, so this exception is
 * only raised while enabling.
 */
export class CiRerunException extends AppException {
  constructor(readonly reason: string) {
    super(422, { reason }, 'fleet.ciRerun', 422);
  }
}

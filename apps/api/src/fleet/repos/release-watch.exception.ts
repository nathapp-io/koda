import { AppException } from '@nathapp/nestjs-common';

/**
 * 422: the release watch cannot be switched on for this repository. Its one reason is
 * `github app required`: watching releases reads them through the GitHub App, so a GitLab
 * repository and a GitHub repository without an installation are both refused. Switching the watch
 * off is never refused, so this exception is only raised while enabling.
 */
export class ReleaseWatchException extends AppException {
  constructor(readonly reason: string) {
    super(422, { reason }, 'fleet.releaseWatch', 422);
  }
}

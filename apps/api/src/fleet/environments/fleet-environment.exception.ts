import { AppException } from '@nathapp/nestjs-common';

/**
 * 422: the environment cannot be used for this repository. Its one reason is `github app
 * required`: reading a version and the releases it is compared with goes through the GitHub App, so
 * a GitLab repository and a GitHub repository without an installation are both refused.
 *
 * The texts live under `fleet.environment` in both languages, like every other refusal of these
 * routes.
 */
export class FleetEnvironmentException extends AppException {
  constructor(readonly reason: string) {
    super(422, { reason }, 'fleet.environment', 422);
  }
}

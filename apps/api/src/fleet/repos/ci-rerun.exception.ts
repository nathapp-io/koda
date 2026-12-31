import { AppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';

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

/**
 * 409: the switch changed while the request was preparing it. Enabling is allowed only after the App
 * proved it may rerun, and the proof this request prepared belongs to a repository row that is no
 * longer the locked one — it was disabled, or re-pointed, while the request waited. Nothing is
 * written: the caller asks again and the new request probes the row it locks.
 */
export class CiRerunChangedException extends ConflictAppException {
  constructor() {
    super({}, 'fleet.ciRerun');
  }
}

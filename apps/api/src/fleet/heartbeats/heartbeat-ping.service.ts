import { Inject, Injectable } from '@nestjs/common';
import { AuthException, ValidationAppException } from '@nathapp/nestjs-common';
import { AUTH_CFG, type IAuthConfig } from '../../config/auth.config';
import { runAsSystem } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { hashSecret } from '../common/fleet-keys';
import { HEARTBEAT_REPOSITORY, type IHeartbeatRepository } from './domain/heartbeat.domain';

/** `exit` is a process exit code: a whole number from 0 to 255. */
export const HEARTBEAT_EXIT_MAX = 255;

/**
 * The bookkeeping reason of a stored ping (`BOOKKEEPING_REASONS`). A ping per run would fill the
 * audit log, so the write is uncounted and the ping records no entry of its own.
 */
const BOOKKEEPING_REASON = 'fleet.heartbeat-ping';

/** The system component id a ping writes as. It owns no `system.*` key family. */
const SYSTEM_ACTOR_ID = 'heartbeat';

const DIGITS = /^\d+$/;

/**
 * US-002: what `POST /heartbeats/ping` does with a script's report.
 *
 * The token is looked at first and `exit` after it, so a caller without a token learns nothing about
 * the query it sent, and a wrong `exit` stores nothing.
 */
@Injectable()
export class HeartbeatPingService {
  constructor(
    @Inject(HEARTBEAT_REPOSITORY) private readonly repo: IHeartbeatRepository,
    @Inject(AUTH_CFG) private readonly authConfig: IAuthConfig,
  ) {}

  /**
   * Stores one ping for the heartbeat holding `token`. A missing and an unknown token get the same
   * `401 fleet.heartbeat.40000`; an `exit` that is not a whole number from 0 to 255 answers
   * `400 fleet.heartbeat.-2` and writes nothing.
   */
  async ping(token: string | undefined, exit: string | undefined, now = new Date()): Promise<void> {
    if (token === undefined || token.length === 0) throw new AuthException({}, 'fleet.heartbeat');
    const tokenHash = hashSecret(this.authConfig.apiKeySecret ?? '', token);
    if (!(await this.repo.hasTokenHash(tokenHash))) throw new AuthException({}, 'fleet.heartbeat');

    const ok = this.isSuccess(exit);
    const stored = await runAsSystem(SYSTEM_ACTOR_ID, () =>
      bookkeeping(BOOKKEEPING_REASON, () => this.repo.ping(tokenHash, ok, now)),
    );
    // The heartbeat was deleted between the lookup and the write: the token is unknown again.
    if (!stored) throw new AuthException({}, 'fleet.heartbeat');
  }

  /** No `exit`, or `0`, is a success; any other exit code from 0 to 255 is a failure. */
  private isSuccess(exit: string | undefined): boolean {
    if (exit === undefined || exit === '') return true;
    if (!DIGITS.test(exit)) throw new ValidationAppException({}, 'fleet.heartbeat');
    const code = Number(exit);
    if (!Number.isSafeInteger(code) || code > HEARTBEAT_EXIT_MAX) {
      throw new ValidationAppException({}, 'fleet.heartbeat');
    }
    return code === 0;
  }
}

import { Inject, Injectable } from '@nestjs/common';
import { HEARTBEAT_REPOSITORY, type HeartbeatRecord, type IHeartbeatRepository } from './domain/heartbeat.domain';

/**
 * US-001: the public read of the heartbeats. Other modules ask this reader; the repository stays
 * private to `HeartbeatsModule`.
 */
@Injectable()
export class HeartbeatReader {
  constructor(@Inject(HEARTBEAT_REPOSITORY) private readonly repository: IHeartbeatRepository) {}

  /** Every heartbeat, by name, at most `HEARTBEATS_MAX`. */
  list(): Promise<HeartbeatRecord[]> {
    return this.repository.list();
  }
}

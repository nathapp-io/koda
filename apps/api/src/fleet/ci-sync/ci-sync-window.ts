import { Injectable } from '@nestjs/common';
import { AppException } from '@nathapp/nestjs-common';

export const CI_SYNC_REQUEST_WINDOW_MS = 30_000;

/**
 * One asked-for sync of a secret every 30 seconds, counted per process. The route throttler counts per
 * caller and ahead of the permission guard, so it cannot carry a limit per secret.
 */
@Injectable()
export class CiSyncWindow {
  private readonly closedUntil = new Map<string, number>();

  /** Throws 429 while the secret's window is closed; otherwise closes it. */
  take(secretId: string): void {
    const now = Date.now();
    for (const [id, until] of this.closedUntil) {
      if (until <= now) this.closedUntil.delete(id);
    }
    if (this.closedUntil.has(secretId)) throw new AppException(429, {}, 'fleet.secrets.syncTooSoon', 429);
    this.closedUntil.set(secretId, now + CI_SYNC_REQUEST_WINDOW_MS);
  }

  /** For a request that queued nothing because it failed. */
  release(secretId: string): void {
    this.closedUntil.delete(secretId);
  }
}

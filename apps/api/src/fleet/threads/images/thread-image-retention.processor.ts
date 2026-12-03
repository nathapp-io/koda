import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { runAsSystemWriter } from '../../../action-context/action-context';
import { AuditRecorder } from '../../../audit/audit-recorder.service';
import { IRetentionConfig, RETENTION_CFG } from '../../../config/retention.config';
import { SystemWriter } from '../../../permissions/system-writer.decorator';
import { ARTIFACT_STORE, type ArtifactStore } from '../../artifacts/artifact-store';
import { CHAT_IMAGE_REPOSITORY, type ChatImage, type ChatImageRepository } from './chat-image.repository';

/** Images read per batch; a short batch ends a pass. */
export const RETENTION_BATCH = 200;
/** A pass stops after this many full batches, so one night's run is bounded (api-data.md). */
export const MAX_PAGES = 50;

const DAY_MS = 86_400_000;
/** An upload nobody ever sent is stale after a day: 20 of them are the per-user upload quota. */
const STALE_UNATTACHED_MS = DAY_MS;

/**
 * thread-images US-010: the nightly image purge.
 *
 * Two passes, each reading `RETENTION_BATCH` rows at a time in `id` order from an `afterId` cursor and
 * stopping on a short batch or after `MAX_PAGES` batches (with one warning naming the pass):
 *
 * - attached images: `findExpirable` answers the attached, unexpired images older than
 *   `THREAD_IMAGE_RETENTION_DAYS`; the object goes first and the row is marked expired second, so a
 *   row is only expired once its bytes are gone. `threadImageDays` null (unset under `NODE_ENV=test`,
 *   or `0`) keeps the bytes forever and skips this pass entirely.
 * - unattached images: `findStaleUnattached` answers the uploads nobody sent within a day. The row is
 *   deleted first and only a row that was still unattached when it was deleted has its object
 *   deleted, so an image a send attached between the select and the delete keeps its row and its
 *   bytes. Nothing is deleted for a row that is no longer unattached. A row that is deleted is
 *   counted — and so audited — even when deleting its object then fails, because the row deletion is
 *   the data-store change; only the bytes are left behind.
 *
 * The cursor is the batch's last id, never the last row that succeeded, so a row that keeps failing
 * is passed over by the next page instead of pinning the pass on it; the next night's run finds it
 * again. 05:45 is the free slot after the webhook delivery (05:00), approval (05:15) and audit (05:30)
 * purges.
 */
@Injectable()
@SystemWriter('system.thread-image.retention')
export class ThreadImageRetentionProcessor {
  private readonly logger = new Logger(ThreadImageRetentionProcessor.name);

  constructor(
    @Inject(CHAT_IMAGE_REPOSITORY) private readonly images: ChatImageRepository,
    @Inject(ARTIFACT_STORE) private readonly artifacts: Pick<ArtifactStore, 'delete'>,
    private readonly config: ConfigService,
    private readonly audit: AuditRecorder,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  /** The cron method is the background entry; the purge runs as `thread-image`. */
  @Cron('45 5 * * *')
  async scheduledPurge(): Promise<void> {
    try {
      await runAsSystemWriter(this, () => this.purge(new Date()));
    } catch (error) {
      // A failed read (the database, the artifact store's listing) ends the run; the next night's run
      // is the retry, and a throwing cron buys nothing — the same rule as the other nightly purges.
      this.logger.error(`Thread image retention failed, will retry next run: ${messageOf(error)}`);
    }
  }

  /** Both passes, then one audit entry for what they changed. `now` is the run's clock. */
  async purge(now: Date): Promise<{ expired: number; removed: number }> {
    const expired = await this.expireAttached(now);
    const removed = await this.removeStaleUnattached(now);
    if (expired > 0 || removed > 0) {
      await this.recordRun(expired, removed);
    }
    return { expired, removed };
  }

  /** The attached pass; nothing at all when the window is null (`0`, or unset under test). */
  private async expireAttached(now: Date): Promise<number> {
    const days = this.config.get<IRetentionConfig>(RETENTION_CFG)?.threadImageDays;
    if (days === null || days === undefined || days <= 0) return 0;

    const before = new Date(now.getTime() - days * DAY_MS);
    return this.runPass(
      'attached',
      (afterId) => this.images.findExpirable(before, afterId, RETENTION_BATCH),
      async (image) => {
        try {
          await this.artifacts.delete(image.storageKey);
          await this.images.markExpired(image.id, now);
          return true;
        } catch (error) {
          // The row stays unexpired, so the next run finds it again; the object is either gone
          // already or deleting it again is a no-op.
          this.logger.warn(`Thread image retention left image ${image.id} unexpired: ${messageOf(error)}`);
          return false;
        }
      },
    );
  }

  /** The unattached pass: the row first, the object only for a row this pass deleted. */
  private async removeStaleUnattached(now: Date): Promise<number> {
    const before = new Date(now.getTime() - STALE_UNATTACHED_MS);
    return this.runPass(
      'unattached',
      (afterId) => this.images.findStaleUnattached(before, afterId, RETENTION_BATCH),
      async (image) => {
        try {
          // False means a send attached it between the read and this delete: the image keeps both
          // its row and its bytes.
          if (!(await this.images.deleteIfUnattached(image.id))) return false;
        } catch (error) {
          this.logger.warn(`Thread image retention left upload ${image.id} in place: ${messageOf(error)}`);
          return false;
        }

        try {
          await this.artifacts.delete(image.storageKey);
        } catch (error) {
          // The row is already gone, so this upload *is* removed: it is counted (and audited), and
          // only its bytes are orphaned — nothing finds them again.
          this.logger.warn(
            `Thread image retention removed upload ${image.id} but left its bytes behind: ${messageOf(error)}`,
          );
        }
        return true;
      },
    );
  }

  /**
   * One pass over `read`: page by `id` from an `afterId` cursor until a short batch, and stop after
   * `MAX_PAGES` full batches with a single warning. `handle` answers whether it counted the row; a
   * row that throws inside `handle` is already logged there and never stops the batch.
   */
  private async runPass(
    pass: 'attached' | 'unattached',
    read: (afterId: string | null) => Promise<ChatImage[]>,
    handle: (image: ChatImage) => Promise<boolean>,
  ): Promise<number> {
    let afterId: string | null = null;
    let handled = 0;

    for (let page = 1; ; page += 1) {
      const batch = await read(afterId);
      for (const image of batch) {
        if (await handle(image)) handled += 1;
      }
      if (batch.length < RETENTION_BATCH) return handled;

      afterId = batch[batch.length - 1].id;
      if (page >= MAX_PAGES) {
        this.logger.warn(
          `Thread image retention stopped the ${pass} pass after ${MAX_PAGES} batches of ${RETENTION_BATCH}; the rest waits for the next run`,
        );
        return handled;
      }
    }
  }

  /** The run's one audit entry, in its own short transaction (never across the two passes). */
  private async recordRun(expired: number, removed: number): Promise<void> {
    await this.txManager.run(async () => {
      await this.audit.record({
        key: 'system.thread-image.retention',
        resourceType: 'chat-image',
        resourceId: 'all',
        projectId: null,
        summary: `expired ${expired} attached image(s) and removed ${removed} stale upload(s)`,
      });
    });
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

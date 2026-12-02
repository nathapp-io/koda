import { Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RETENTION_CFG } from '../../../config/retention.config';
import { SYSTEM_WRITER_METADATA } from '../../../permissions/system-writer.decorator';
import type { ChatImage } from './chat-image.repository';
import { ThreadImageRetentionProcessor } from './thread-image-retention.processor';

/**
 * thread-images US-010: the nightly two-pass image purge, driven through an in-memory repository that
 * honours the `ChatImageRepository` contract (`findExpirable` / `findStaleUnattached` filter by age
 * and page by `id`) plus an artifact store that records what it deleted. No database, no clock: the
 * purge takes the run's `now`, so every window is an exact date in these tests.
 */

/** The run's clock: 05:45, the cron slot. */
const NOW = new Date('2026-12-02T05:45:00.000Z');
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** The processor's page size, restated so a change to it fails a test rather than hiding. */
const PAGE_SIZE = 200;
/** The processor's page cap, restated for the same reason. */
const MAX_PAGES = 50;

const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * DAY_MS);
const hoursAgo = (hours: number): Date => new Date(NOW.getTime() - hours * HOUR_MS);

/** One stored image; override the columns a test cares about. */
function imageOf(id: string, patch: Partial<ChatImage> = {}): ChatImage {
  return {
    id,
    uploaderId: 'user-1',
    projectId: 'p1',
    threadId: null,
    messageId: null,
    position: null,
    mime: 'image/png',
    sizeBytes: 10,
    sha256: 'a'.repeat(64),
    width: 1,
    height: 1,
    storageKey: `thread-images/${id}`,
    createdAt: daysAgo(1),
    attachedAt: null,
    expiredAt: null,
    ...patch,
  };
}

const byId = (a: ChatImage, b: ChatImage): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** An in-memory `ChatImageRepository` that keeps the paging and age rules the real one implements. */
function fakeImages(rows: readonly ChatImage[]) {
  const rowsById = new Map(rows.map((row) => [row.id, { ...row }]));
  const findExpirable = vi.fn(async (before: Date, afterId: string | null, limit: number) =>
    [...rowsById.values()]
      .filter(
        (row) =>
          row.attachedAt !== null &&
          row.expiredAt === null &&
          row.attachedAt.getTime() < before.getTime() &&
          (afterId === null || row.id > afterId),
      )
      .sort(byId)
      .slice(0, limit)
      .map((row) => ({ ...row })),
  );
  const findStaleUnattached = vi.fn(async (before: Date, afterId: string | null, limit: number) =>
    [...rowsById.values()]
      .filter(
        (row) =>
          row.attachedAt === null &&
          row.createdAt.getTime() < before.getTime() &&
          (afterId === null || row.id > afterId),
      )
      .sort(byId)
      .slice(0, limit)
      .map((row) => ({ ...row })),
  );
  const markExpired = vi.fn(async (id: string, at: Date) => {
    const row = rowsById.get(id);
    if (row !== undefined) row.expiredAt = at;
  });
  const deleteIfUnattached = vi.fn(async (id: string) => {
    const row = rowsById.get(id);
    if (row === undefined || row.attachedAt !== null) return false;
    rowsById.delete(id);
    return true;
  });

  return { rowsById, findExpirable, findStaleUnattached, markExpired, deleteIfUnattached };
}

function setup(opts: {
  threadImageDays?: number | null;
  rows?: readonly ChatImage[];
  failDeletes?: readonly string[];
} = {}) {
  const images = fakeImages(opts.rows ?? []);
  const failing = new Set(opts.failDeletes ?? []);
  const deleted: string[] = [];
  const artifacts = {
    delete: vi.fn(async (key: string) => {
      if (failing.has(key)) throw new Error('artifact store unavailable');
      deleted.push(key);
    }),
  };
  const recorded: { key: string; resourceType: string; resourceId: string; summary?: string }[] = [];
  const audit = {
    record: vi.fn(async (entry: { key: string; resourceType: string; resourceId: string; summary?: string }) => {
      recorded.push(entry);
    }),
  };
  let transactions = 0;
  const txManager = {
    run: <T>(fn: () => Promise<T>): Promise<T> => {
      transactions += 1;
      return fn();
    },
    getClient: () => undefined,
    isInTransaction: () => false,
  };
  const config = {
    get: vi.fn(<T>(key: string): T | undefined =>
      key === RETENTION_CFG ? ({ threadImageDays: opts.threadImageDays === undefined ? 90 : opts.threadImageDays } as T) : undefined,
    ),
  };
  const processor = new ThreadImageRetentionProcessor(
    images as never,
    artifacts as never,
    config as never,
    audit as never,
    txManager as never,
  );

  return {
    processor,
    images,
    artifacts,
    deleted,
    recorded,
    transactionCount: () => transactions,
  };
}

/** The messages `Logger.prototype.warn` received during `fn`, from a cleared spy. */
async function warningsOf(fn: () => Promise<unknown>): Promise<string[]> {
  const warn = vi.mocked(Logger.prototype.warn);
  warn.mockClear();

  await fn();

  return warn.mock.calls.map((call) => String(call[0]));
}

describe('ThreadImageRetentionProcessor (thread-images US-010)', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('AC-2: carries the system writer key and runs at 05:45, after the 05:00/05:15/05:30 purges', () => {
    const { processor } = setup();

    expect(Reflect.getMetadata(SYSTEM_WRITER_METADATA, ThreadImageRetentionProcessor)).toBe(
      'system.thread-image.retention',
    );
    const cronOptions = new Reflector().get('SCHEDULE_CRON_OPTIONS', processor.scheduledPurge);
    expect(cronOptions).toMatchObject({ cronTime: '45 5 * * *' });
  });

  it('AC-3: deletes the object of an image attached 91 days ago and marks it expired', async () => {
    const old = imageOf('img-old', { attachedAt: daysAgo(91) });
    const { processor, images, deleted } = setup({ threadImageDays: 90, rows: [old] });

    await processor.purge(NOW);

    expect(images.findExpirable).toHaveBeenCalledWith(daysAgo(90), null, PAGE_SIZE);
    expect(deleted).toEqual(['thread-images/img-old']);
    expect(images.markExpired).toHaveBeenCalledWith('img-old', NOW);
    expect(images.rowsById.get('img-old')?.expiredAt).toEqual(NOW);
  });

  it('AC-4: leaves an image attached 89 days ago untouched', async () => {
    const recent = imageOf('img-recent', { attachedAt: daysAgo(89) });
    const { processor, images, deleted } = setup({ threadImageDays: 90, rows: [recent] });

    await processor.purge(NOW);

    expect(deleted).toEqual([]);
    expect(images.markExpired).not.toHaveBeenCalled();
    expect(images.rowsById.get('img-recent')?.expiredAt).toBeNull();
  });

  it('AC-5: with threadImageDays null the attached pass deletes nothing', async () => {
    const old = imageOf('img-old', { attachedAt: daysAgo(5_000) });
    const { processor, images, deleted } = setup({ threadImageDays: null, rows: [old] });

    await processor.purge(NOW);

    expect(images.findExpirable).not.toHaveBeenCalled();
    expect(deleted).toEqual([]);
    expect(images.markExpired).not.toHaveBeenCalled();
  });

  it('the unattached sweep still runs when threadImageDays is null', async () => {
    const stale = imageOf('img-stale', { createdAt: hoursAgo(25) });
    const { processor, images, deleted } = setup({ threadImageDays: null, rows: [stale] });

    await processor.purge(NOW);

    expect(images.findStaleUnattached).toHaveBeenCalledWith(hoursAgo(24), null, PAGE_SIZE);
    expect(deleted).toEqual(['thread-images/img-stale']);
  });

  it('AC-6: deletes the row and then the object of a 25-hour-old upload, and keeps a 23-hour-old one', async () => {
    const stale = imageOf('img-stale', { createdAt: hoursAgo(25) });
    const fresh = imageOf('img-fresh', { createdAt: hoursAgo(23) });
    const { processor, images, artifacts, deleted } = setup({ rows: [stale, fresh] });

    await processor.purge(NOW);

    expect(images.findStaleUnattached).toHaveBeenCalledWith(hoursAgo(24), null, PAGE_SIZE);
    expect(images.deleteIfUnattached).toHaveBeenCalledTimes(1);
    expect(images.deleteIfUnattached).toHaveBeenCalledWith('img-stale');
    expect(images.rowsById.has('img-stale')).toBe(false);
    expect(deleted).toEqual(['thread-images/img-stale']);
    // The row goes first, so the object of a row that is no longer unattached is never deleted.
    expect(images.deleteIfUnattached.mock.invocationCallOrder[0]).toBeLessThan(
      artifacts.delete.mock.invocationCallOrder[0],
    );

    // The 23-hour-old upload keeps its row and its bytes.
    expect(images.rowsById.has('img-fresh')).toBe(true);
    expect(deleted).not.toContain('thread-images/img-fresh');
  });

  it('AC-7: an image attached between the select and the delete keeps its row and its bytes', async () => {
    const stale = imageOf('img-claimed', { createdAt: hoursAgo(25) });
    const { processor, images, deleted } = setup({ rows: [stale] });
    // The send that attaches it commits after the sweep read the row: `deleteIfUnattached` matches
    // nothing now, which is the repository's answer to a row that is no longer unattached.
    images.deleteIfUnattached.mockImplementationOnce(async (id: string) => {
      const row = images.rowsById.get(id);
      if (row !== undefined) row.attachedAt = hoursAgo(1);
      return false;
    });

    await processor.purge(NOW);

    expect(deleted).toEqual([]);
    expect(images.rowsById.get('img-claimed')?.attachedAt).not.toBeNull();
  });

  /**
   * Fix round 1 (F1): an object delete that fails *after* the row was deleted leaves an orphan object,
   * but the row deletion is a committed data-store change, so the run has to count it and record its
   * audit entry instead of reporting nothing changed.
   */
  it('counts an upload whose row was deleted even when its object delete fails, so the run is audited', async () => {
    const stale = imageOf('img-stale', { createdAt: hoursAgo(25) });
    const { processor, images, deleted, recorded } = setup({
      rows: [stale],
      failDeletes: ['thread-images/img-stale'],
    });

    const warnings = await warningsOf(() => processor.purge(NOW));

    // The row is gone (row first, as the spec orders it) and only its bytes are left behind.
    expect(images.rowsById.has('img-stale')).toBe(false);
    expect(deleted).toEqual([]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.summary).toContain('removed 1 stale upload(s)');
    expect(warnings).toEqual([expect.stringContaining('img-stale')]);
  });

  it('AC-8: a failing object delete leaves that image unexpired and the batch continues', async () => {
    const failing = imageOf('img-a', { attachedAt: daysAgo(120) });
    const passing = imageOf('img-b', { attachedAt: daysAgo(120) });
    const { processor, images, deleted } = setup({
      threadImageDays: 90,
      rows: [failing, passing],
      failDeletes: ['thread-images/img-a'],
    });

    const warnings = await warningsOf(() => processor.purge(NOW));

    expect(images.rowsById.get('img-a')?.expiredAt).toBeNull();
    expect(images.markExpired).not.toHaveBeenCalledWith('img-a', NOW);
    expect(images.rowsById.get('img-b')?.expiredAt).toEqual(NOW);
    expect(deleted).toEqual(['thread-images/img-b']);
    expect(warnings).toEqual([expect.stringContaining('img-a')]);
  });

  it('AC-9: a full first batch moves the cursor to its last id', async () => {
    const { processor, images } = setup({ threadImageDays: 90 });
    const fullBatch = (start: number) =>
      Array.from({ length: PAGE_SIZE }, (_unused, index) =>
        imageOf(`img-${String(start + index).padStart(4, '0')}`, { attachedAt: daysAgo(91) }),
      );
    images.findExpirable.mockResolvedValueOnce(fullBatch(0)).mockResolvedValueOnce([imageOf('img-9999', {
      attachedAt: daysAgo(91),
    })]);

    await processor.purge(NOW);

    expect(images.findExpirable).toHaveBeenCalledTimes(2);
    expect(images.findExpirable.mock.calls[0]).toEqual([daysAgo(90), null, PAGE_SIZE]);
    expect(images.findExpirable.mock.calls[1]).toEqual([daysAgo(90), 'img-0199', PAGE_SIZE]);
  });

  it('AC-10: stops after 50 full batches and logs one warning naming the pass', async () => {
    const { processor, images } = setup({ threadImageDays: 90 });
    let page = 0;
    images.findExpirable.mockImplementation(async () => {
      const start = page * PAGE_SIZE;
      page += 1;
      return Array.from({ length: PAGE_SIZE }, (_unused, index) =>
        imageOf(`img-${String(start + index).padStart(6, '0')}`, { attachedAt: daysAgo(91) }),
      );
    });

    const warnings = await warningsOf(() => processor.purge(NOW));

    expect(images.findExpirable).toHaveBeenCalledTimes(MAX_PAGES);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/attached/);
    expect(warnings[0]).toContain(String(MAX_PAGES));
  });

  it('records one audit entry naming both passes, in a transaction, when images changed', async () => {
    const { processor, recorded, transactionCount } = setup({
      threadImageDays: 90,
      rows: [imageOf('img-old', { attachedAt: daysAgo(91) }), imageOf('img-stale', { createdAt: hoursAgo(25) })],
    });

    await processor.purge(NOW);

    expect(recorded).toEqual([
      {
        key: 'system.thread-image.retention',
        resourceType: 'chat-image',
        resourceId: 'all',
        projectId: null,
        summary: expect.stringContaining('1 attached image(s)'),
      },
    ]);
    expect(recorded[0]?.summary).toContain('1 stale upload(s)');
    expect(transactionCount()).toBe(1);
  });

  it('records no audit entry when nothing was expired or removed', async () => {
    const { processor, recorded, transactionCount } = setup({ rows: [] });

    await processor.purge(NOW);

    expect(recorded).toEqual([]);
    expect(transactionCount()).toBe(0);
  });

  it('logs and swallows a failing read instead of throwing out of the cron', async () => {
    const { processor, images } = setup({ threadImageDays: 90 });
    images.findExpirable.mockRejectedValue(new Error('connection terminated'));
    const errorLog = vi.mocked(Logger.prototype.error);
    errorLog.mockClear();

    await expect(processor.scheduledPurge()).resolves.toBeUndefined();

    expect(errorLog.mock.calls.map((call) => String(call[0]))).toEqual([
      'Thread image retention failed, will retry next run: connection terminated',
    ]);
  });
});

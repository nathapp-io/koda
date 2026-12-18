import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createMemoryLogger, type MemoryLogger } from '../logger';
import { makeTempDirs } from '../../test/helpers/tmp';
import {
  anchorSpecRoot,
  openSpecForUpload,
  openSpecInRoot,
  ThreadSpecUploader,
  type ThreadSpecTarget,
  type ThreadSpecUploadCall,
  type UploadThreadSpecVersionFn,
} from './thread-spec-upload';

/**
 * thread-spec-upload US-004 / branch fix B3: the spec uploader reads a worktree's spec through a safely opened,
 * bounded regular-file handle, refusing any symlink on the checkout path and never reopening the checked pathname.
 * Real files and real symlinks; only the upload route is a spy.
 */

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

async function writeSpec(dir: string, feature: string, content: string | Buffer): Promise<string> {
  const featureDir = join(dir, '.nax', 'features', feature);
  await mkdir(featureDir, { recursive: true });
  const path = join(featureDir, 'spec.md');
  await writeFile(path, content);
  return path;
}

function uploader(dir: string, feature: string, log: MemoryLogger, upload: UploadThreadSpecVersionFn): ThreadSpecUploader {
  const target: ThreadSpecTarget = { dir, feature };
  return new ThreadSpecUploader({
    jobId: 'job-1', leaseEpoch: 2, upload, targets: () => [target], log, now: () => 0, sleep: async () => undefined,
  });
}

function spyUpload(): { calls: ThreadSpecUploadCall[]; upload: UploadThreadSpecVersionFn } {
  const calls: ThreadSpecUploadCall[] = [];
  const upload: UploadThreadSpecVersionFn = async (call) => {
    calls.push(call);
    return { ok: true, version: 1, created: true };
  };
  return { calls, upload };
}

describe('ThreadSpecUploader path safety (branch fix B3)', () => {
  test('uploads a regular spec file under the checkout', async () => {
    const dir = await tmp.make('spec-ok');
    await writeSpec(dir, 'f', 'draft');
    const { calls, upload } = spyUpload();
    const log = createMemoryLogger();

    await uploader(dir, 'f', log, upload).pass();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ jobId: 'job-1', leaseEpoch: 2, content: 'draft' });
  });

  test('refuses a symlinked ancestor directory instead of reading outside the checkout', async () => {
    const outside = await tmp.make('spec-outside-nax');
    await mkdir(join(outside, 'features', 'f'), { recursive: true });
    await writeFile(join(outside, 'features', 'f', 'spec.md'), 'host secret');
    const dir = await tmp.make('spec-wt-nax');
    await symlink(outside, join(dir, '.nax'));
    const { calls, upload } = spyUpload();
    const log = createMemoryLogger();

    await uploader(dir, 'f', log, upload).pass();

    expect(calls).toEqual([]);
    expect(log.lines.some((line) => line.level === 'warn' && /symlink/i.test(line.message))).toBe(true);
  });

  test('refuses a symlinked feature directory', async () => {
    const outside = await tmp.make('spec-outside-feature');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'spec.md'), 'host secret');
    const dir = await tmp.make('spec-wt-feature');
    await mkdir(join(dir, '.nax', 'features'), { recursive: true });
    await symlink(outside, join(dir, '.nax', 'features', 'f'));
    const { calls, upload } = spyUpload();
    const log = createMemoryLogger();

    await uploader(dir, 'f', log, upload).pass();

    expect(calls).toEqual([]);
    expect(log.lines.some((line) => line.level === 'warn' && /symlink/i.test(line.message))).toBe(true);
  });

  test('refuses a symlinked spec file', async () => {
    const outside = await tmp.make('spec-outside-file');
    const secret = join(outside, 'secret.md');
    await writeFile(secret, 'host secret');
    const dir = await tmp.make('spec-wt-file');
    await mkdir(join(dir, '.nax', 'features', 'f'), { recursive: true });
    await symlink(secret, join(dir, '.nax', 'features', 'f', 'spec.md'));
    const { calls, upload } = spyUpload();
    const log = createMemoryLogger();

    await uploader(dir, 'f', log, upload).pass();

    expect(calls).toEqual([]);
    expect(log.lines.some((line) => line.level === 'warn' && /symlink/i.test(line.message))).toBe(true);
  });

  test('reads the opened file, so replacing the path after the checks cannot redirect the upload', async () => {
    const dir = await tmp.make('spec-replace');
    const path = await writeSpec(dir, 'f', 'the checked draft');
    const outside = await tmp.make('spec-replace-outside');
    const secret = join(outside, 'secret.md');
    await writeFile(secret, 'host secret');

    const opened = await openSpecForUpload(dir, 'f');
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error('expected the regular spec to open');

    // Replace the checked path after the open: the handle still reads the checked file, never the outside one.
    await rm(path);
    await symlink(secret, path);
    try {
      const bytes = await opened.readBounded();
      expect(bytes?.toString('utf8')).toBe('the checked draft');
    } finally {
      await opened.close();
    }
    // A fresh open after the replacement refuses the symlink.
    const afterReplacement = await openSpecForUpload(dir, 'f');
    expect(afterReplacement.ok).toBe(false);
    if (!afterReplacement.ok) expect(afterReplacement.reason).toBe('symlink');
  });

  test('refuses non-storable spec text (a NUL) with a warning and no upload', async () => {
    const dir = await tmp.make('spec-nul');
    await writeSpec(dir, 'f', 'a\0b');
    const { calls, upload } = spyUpload();
    const log = createMemoryLogger();

    await uploader(dir, 'f', log, upload).pass();

    expect(calls).toEqual([]);
    expect(log.lines.some((line) => line.level === 'warn' && /storable/i.test(line.message))).toBe(true);
  });

  /**
   * Branch fix B3 (reviewer finding): the descent is anchored to the checkout root's directory descriptor, so an
   * ancestor replaced *after* the anchor is refused rather than resolved through the new pathname.
   */
  test('refuses an ancestor replaced by a symlink after the checkout root is anchored', async () => {
    const dir = await tmp.make('spec-anchor-real');
    await writeSpec(dir, 'f', 'the checked draft');
    const outside = await tmp.make('spec-anchor-outside');
    await mkdir(join(outside, 'features', 'f'), { recursive: true });
    await writeFile(join(outside, 'features', 'f', 'spec.md'), 'host secret');

    const anchored = await anchorSpecRoot(dir);
    expect(anchored.ok).toBe(true);
    if (!anchored.ok) throw new Error('expected the checkout root to anchor');
    try {
      // Swap the ancestor for a symlink to the host tree while the descriptor is already held.
      await rm(join(dir, '.nax'), { recursive: true, force: true });
      await symlink(outside, join(dir, '.nax'));

      const opened = await openSpecInRoot(anchored.root, 'f');
      expect(opened.ok).toBe(false);
      if (!opened.ok) expect(opened.reason).toBe('symlink');
    } finally {
      await anchored.root.close();
    }
  });

  /**
   * Branch fix B3: the pre-fix checks re-walked the pathname for every read, so an ancestor swapped to a symlink
   * inside that window could redirect the read. The upload must never carry host content, however often the swap
   * wins the race.
   */
  test('never reads outside the checkout while an ancestor is swapped concurrently', async () => {
    const dir = await tmp.make('spec-race');
    await writeSpec(dir, 'f', 'the checked draft');
    const outside = await tmp.make('spec-race-outside');
    await mkdir(join(outside, 'features', 'f'), { recursive: true });
    await writeFile(join(outside, 'features', 'f', 'spec.md'), 'host secret');
    const live = join(dir, '.nax');
    const parked = join(dir, '.nax-parked');

    let swapping = true;
    const swapper = (async () => {
      while (swapping) {
        await rename(live, parked).catch(() => undefined);
        await symlink(outside, live).catch(() => undefined);
        await rm(live, { force: true }).catch(() => undefined);
        await rename(parked, live).catch(() => undefined);
      }
    })();
    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const opened = await openSpecForUpload(dir, 'f');
        if (!opened.ok) {
          expect(['missing', 'symlink', 'changed', 'error']).toContain(opened.reason);
          continue;
        }
        try {
          const bytes = await opened.readBounded();
          expect(bytes?.toString('utf8')).toBe('the checked draft');
        } finally {
          await opened.close();
        }
      }
    } finally {
      swapping = false;
      await swapper;
      await rm(live, { force: true }).catch(() => undefined);
      await rename(parked, live).catch(() => undefined);
    }
  });
});

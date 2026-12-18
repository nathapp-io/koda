import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createMemoryLogger, type MemoryLogger } from '../logger';
import { makeTempDirs } from '../../test/helpers/tmp';
import {
  anchorSpecRoot,
  openSpecForUpload,
  openSpecInRoot,
  ThreadSpecUploader,
  type SpecOpenHost,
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

function uploader(
  dir: string,
  feature: string,
  log: MemoryLogger,
  upload: UploadThreadSpecVersionFn,
  host?: SpecOpenHost,
): ThreadSpecUploader {
  const target: ThreadSpecTarget = { dir, feature };
  return new ThreadSpecUploader({
    jobId: 'job-1', leaseEpoch: 2, upload, targets: () => [target], log, now: () => 0, sleep: async () => undefined,
    ...(host === undefined ? {} : { host }),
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
   * Branch fix B3 (D-3): the descent exists on Linux and the kernel's atomic refusal on Darwin. A host with neither
   * must refuse the read — the pathname fallback re-checked components after the fact, which cannot confine a read
   * that races an ancestor replacement. The spec below is a real, readable file, so a fallback would have uploaded it.
   */
  test('branch fix B3 (D-3): a host with no descriptor traversal refuses instead of opening by pathname', async () => {
    const dir = await tmp.make('spec-no-traversal');
    await writeSpec(dir, 'f', 'the checked draft');
    const { calls, upload } = spyUpload();
    const log = createMemoryLogger();
    const host: SpecOpenHost = { atomicPathOpen: false, descriptorTraversal: null };

    const opened = await openSpecForUpload(dir, 'f', undefined, host);
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.reason).toBe('error');

    await uploader(dir, 'f', log, upload, host).pass();
    expect(calls).toEqual([]);
    expect(log.lines.some((line) => line.level === 'warn' && /could not be read/i.test(line.message))).toBe(true);
  });

  test('branch fix B3 (D-3): a descriptor traversal that fails unexpectedly is not retried by pathname', async () => {
    const dir = await tmp.make('spec-traversal-error');
    await writeSpec(dir, 'f', 'the checked draft');
    const { calls, upload } = spyUpload();
    const log = createMemoryLogger();
    let asked = 0;
    const host: SpecOpenHost = {
      atomicPathOpen: false,
      descriptorTraversal: async () => {
        asked += 1;
        return { ok: false, reason: 'error', error: 'EIO: descriptor traversal failed' };
      },
    };

    await uploader(dir, 'f', log, upload, host).pass();

    expect(asked).toBe(1);
    expect(calls).toEqual([]);
    expect(log.lines.some((line) => line.level === 'warn' && /could not be read/i.test(line.message))).toBe(true);
  });

  test('branch fix B3 (D-3): the atomic path open is retained for a host that offers it', async () => {
    const dir = await tmp.make('spec-atomic-path');
    await writeSpec(dir, 'f', 'the checked draft');
    const { calls, upload } = spyUpload();
    const log = createMemoryLogger();
    const host: SpecOpenHost = { atomicPathOpen: true, descriptorTraversal: null };

    await uploader(dir, 'f', log, upload, host).pass();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ content: 'the checked draft' });
  });

  /**
   * Branch fix B11 (D-5): opening a FIFO with `O_RDONLY` alone parks until a writer appears, stalling every later
   * pass of this job behind it. `O_NONBLOCK` answers at once and the regular-file check refuses it; a real spec
   * restored at the path is uploaded by the next pass.
   */
  test('branch fix B11 (D-5): a FIFO at the spec path is refused at once and the next pass recovers', async () => {
    const dir = await tmp.make('spec-fifo');
    const featureDir = join(dir, '.nax', 'features', 'f');
    await mkdir(featureDir, { recursive: true });
    const path = join(featureDir, 'spec.md');
    execFileSync('mkfifo', [path]);
    const { calls, upload } = spyUpload();
    const log = createMemoryLogger();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const blocked = new Promise<'blocked'>((resolve) => { timer = setTimeout(() => resolve('blocked'), 2_000); });
    const opened = await Promise.race([openSpecForUpload(dir, 'f'), blocked]);
    clearTimeout(timer);
    expect(opened).not.toBe('blocked');
    if (opened === 'blocked' || opened.ok) throw new Error('expected the FIFO to be refused');
    expect(opened.reason).toBe('not-file');

    await uploader(dir, 'f', log, upload).pass();
    expect(calls).toEqual([]);
    expect(log.lines.some((line) => line.level === 'warn' && /not a regular file/i.test(line.message))).toBe(true);

    await rm(path);
    await writeFile(path, 'after the fifo');
    await uploader(dir, 'f', log, upload).pass();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ content: 'after the fifo' });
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

describe('ThreadSpecUploader log noise (R-L1)', () => {
  test('a missing spec is logged at debug, never warned about', async () => {
    const dir = await tmp.make('spec-absent');
    const { upload } = spyUpload();
    const log = createMemoryLogger();
    const run = uploader(dir, 'f', log, upload);

    await run.pass();
    await run.pass();

    expect(log.lines.filter((line) => line.level === 'debug' && /missing/.test(line.message))).toHaveLength(2);
    expect(log.lines.some((line) => line.level === 'warn')).toBe(false);
  });

  test('a spec that stays too large warns once per job, and a different size warns again', async () => {
    const dir = await tmp.make('spec-big');
    const { calls, upload } = spyUpload();
    const log = createMemoryLogger();
    const run = uploader(dir, 'f', log, upload);
    await writeSpec(dir, 'f', Buffer.alloc(262_145, 0x61));

    await run.pass();
    await run.pass();
    const tooLarge = () => log.lines.filter((line) => line.level === 'warn' && /too large/.test(line.message)).length;
    expect(tooLarge()).toBe(1);

    await writeSpec(dir, 'f', Buffer.alloc(262_146, 0x61));
    await run.pass();
    expect(tooLarge()).toBe(2);
    expect(calls).toEqual([]);
  });

  test('a spec that stays non-storable warns once per job', async () => {
    const dir = await tmp.make('spec-nul-once');
    await writeSpec(dir, 'f', 'a\0b');
    const { upload } = spyUpload();
    const log = createMemoryLogger();
    const run = uploader(dir, 'f', log, upload);

    await run.pass();
    await run.pass();

    expect(log.lines.filter((line) => line.level === 'warn' && /storable/.test(line.message))).toHaveLength(1);
  });
});


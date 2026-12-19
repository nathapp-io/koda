import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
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
  type ReportThreadSpecRefusalFn,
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
  report?: ReportThreadSpecRefusalFn,
  repoId?: string,
): ThreadSpecUploader {
  const target: ThreadSpecTarget = { dir, feature, ...(repoId === undefined ? {} : { repoId }) };
  return new ThreadSpecUploader({
    jobId: 'job-1', leaseEpoch: 2, upload, targets: () => [target], log, now: () => 0, sleep: async () => undefined,
    ...(host === undefined ? {} : { host }), ...(report === undefined ? {} : { report }),
  });
}

function refusalHost(reason: 'refused-path' | 'symlink' | 'not-file' | 'too-large', bytes?: number): SpecOpenHost {
  return {
    atomicPathOpen: false,
    descriptorTraversal: async () => ({ ok: false, reason, ...(bytes === undefined ? {} : { bytes }) }),
  };
}

function spyReport(answer: { ok: true } | { ok: false; reason: 'no_worktree' } = { ok: true }): {
  calls: Parameters<ReportThreadSpecRefusalFn>[0][];
  report: ReportThreadSpecRefusalFn;
} {
  const calls: Parameters<ReportThreadSpecRefusalFn>[0][] = [];
  return { calls, report: async (call) => { calls.push(call); return answer; } };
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

describe('ThreadSpecUploader refusal reporting (US-004)', () => {
  test('AC-1: reports oversized bytes for the target worktree without uploading', async () => {
    const dir = await tmp.make('report-big');
    const { calls: uploads, upload } = spyUpload();
    const { calls, report } = spyReport();
    const run = uploader(dir, 'f', createMemoryLogger(), upload, refusalHost('too-large', 300000), report, 'R1');
    await run.pass();
    expect(calls).toEqual([{ jobId: 'job-1', leaseEpoch: 2, repoId: 'R1', reason: 'too_large', bytes: 300000 }]);
    expect(uploads).toEqual([]);
  });

  test.each([
    ['AC-2', 'symlink'], ['AC-3', 'not-file'], ['AC-4', 'refused-path'],
  ] as const)('%s: %s reports unreadable without bytes', async (_ac, reason) => {
    const dir = await tmp.make(`report-${reason}`);
    const { calls, upload } = spyUpload();
    const { calls: reports, report } = spyReport();
    await uploader(dir, 'f', createMemoryLogger(), upload, refusalHost(reason), report).pass();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ reason: 'unreadable' });
    expect('bytes' in reports[0]).toBe(false);
    expect(calls).toEqual([]);
  });

  test('AC-5: reports NUL text and byte count without uploading', async () => {
    const dir = await tmp.make('report-nul');
    await writeSpec(dir, 'f', 'a\0b');
    const { calls, upload } = spyUpload();
    const { calls: reports, report } = spyReport();
    await uploader(dir, 'f', createMemoryLogger(), upload, undefined, report).pass();
    expect(reports).toEqual([{ jobId: 'job-1', leaseEpoch: 2, reason: 'not_text', bytes: 3 }]);
    expect(calls).toEqual([]);
  });

  test('AC-6: missing, changed and error outcomes are not reported', async () => {
    for (const reason of ['missing', 'changed', 'error'] as const) {
      const dir = await tmp.make(`report-${reason}`);
      const host: SpecOpenHost = { atomicPathOpen: false, descriptorTraversal: async () => ({ ok: false, reason }) };
      const { calls: reports, report } = spyReport();
      await uploader(dir, 'f', createMemoryLogger(), spyUpload().upload, host, report).pass();
      expect(reports).toEqual([]);
    }
  });

  test('AC-7: successful duplicate report is remembered', async () => {
    const dir = await tmp.make('report-dedupe');
    const { calls, report } = spyReport();
    const run = uploader(dir, 'f', createMemoryLogger(), spyUpload().upload, refusalHost('too-large', 300000), report);
    await run.pass(); await run.pass();
    expect(calls).toHaveLength(1);
  });

  test('AC-8: report slot tracks changing refusal sizes', async () => {
    const dir = await tmp.make('report-size-sequence');
    const sizes = [300000, 400000, 300000];
    const { calls, report } = spyReport();
    const run = uploader(dir, 'f', createMemoryLogger(), spyUpload().upload, undefined, report);
    for (const size of sizes) { await writeSpec(dir, 'f', Buffer.alloc(size, 0x61)); await run.pass(); }
    expect(calls.map((call) => call.bytes)).toEqual(sizes);
  });

  test('AC-9: accepted content upload clears refusal memory', async () => {
    const dir = await tmp.make('report-content-clears');
    await writeSpec(dir, 'f', Buffer.alloc(300000, 0x61));
    const { calls, report } = spyReport();
    const run = uploader(dir, 'f', createMemoryLogger(), spyUpload().upload, undefined, report);
    await run.pass(); await writeSpec(dir, 'f', 'accepted'); await run.pass();
    await writeSpec(dir, 'f', Buffer.alloc(300000, 0x61)); await run.pass();
    expect(calls).toHaveLength(2);
  });

  test('AC-10: rejected report retries and logs the exact transport failure', async () => {
    const dir = await tmp.make('report-reject');
    let count = 0;
    const report: ReportThreadSpecRefusalFn = async () => { count += 1; if (count === 1) throw new Error('offline'); return { ok: true }; };
    const log = createMemoryLogger();
    const run = uploader(dir, 'f', log, spyUpload().upload, refusalHost('too-large', 300000), report);
    await run.pass(); await run.pass();
    expect(count).toBe(2);
    expect(log.lines.some((line) => line.message === 'thread spec refusal report failed')).toBe(true);
    // #702 R-L4: the failure names its cause, like the upload path's warning does.
    expect(log.lines.find((line) => line.message === 'thread spec refusal report failed')?.fields).toMatchObject({ error: 'offline' });
  });

  test('AC-11: successful refusal report invalidates the acknowledged hash', async () => {
    const dir = await tmp.make('report-invalidates-hash');
    await writeSpec(dir, 'f', 'same text');
    const { calls: uploads, upload } = spyUpload();
    const { report } = spyReport();
    const run = uploader(dir, 'f', createMemoryLogger(), upload, undefined, report);
    await run.pass();
    await writeSpec(dir, 'f', Buffer.alloc(300000, 0x61)); await run.pass();
    await writeSpec(dir, 'f', 'same text'); await run.pass();
    expect(uploads).toHaveLength(2);
  });

  test('AC-12: close does not re-report a remembered refusal', async () => {
    const dir = await tmp.make('report-close');
    const { calls, report } = spyReport();
    const run = uploader(dir, 'f', createMemoryLogger(), spyUpload().upload, refusalHost('too-large', 300000), report);
    await run.pass(); await run.close();
    expect(calls).toHaveLength(1);
  });

  test('AC-13: answered content refusal clears non-text report memory', async () => {
    const dir = await tmp.make('report-not-text-clears');
    const { calls, report } = spyReport();
    const upload: UploadThreadSpecVersionFn = async () => ({ ok: false, reason: 'too_large' });
    const run = uploader(dir, 'f', createMemoryLogger(), upload, undefined, report);
    await writeSpec(dir, 'f', '12345678901\0'); await run.pass();
    await writeSpec(dir, 'f', '123456789012'); await run.pass();
    await writeSpec(dir, 'f', '12345678901\0'); await run.pass();
    expect(calls).toHaveLength(2);
  });

  test('AC-14: no_worktree report answer is not remembered', async () => {
    const dir = await tmp.make('report-no-worktree');
    const { calls, report } = spyReport({ ok: false, reason: 'no_worktree' });
    const run = uploader(dir, 'f', createMemoryLogger(), spyUpload().upload, refusalHost('too-large', 300000), report);
    await run.pass(); await run.pass();
    expect(calls).toHaveLength(2);
  });

  test('AC-15: without report, oversized refusal keeps its warning', async () => {
    const dir = await tmp.make('report-optional');
    const log = createMemoryLogger();
    const { calls, upload } = spyUpload();
    await uploader(dir, 'f', log, upload, refusalHost('too-large', 300000)).pass();
    expect(log.lines.some((line) => line.message === 'thread spec is too large to upload')).toBe(true);
    expect(calls).toEqual([]);
  });

  test('branch fix B2: an API too_large refusal of decoded invalid UTF-8 invalidates the acknowledged hash', async () => {
    const dir = await tmp.make('report-decoded-too-large');
    await writeSpec(dir, 'f', 'text');
    const calls: ThreadSpecUploadCall[] = [];
    // The API counts the decoded content's UTF-8 bytes: 100000 bytes of 0xff decode to 300000 bytes of U+FFFD.
    const upload: UploadThreadSpecVersionFn = async (call) => {
      calls.push(call);
      return Buffer.byteLength(call.content, 'utf8') > 262_144
        ? { ok: false, reason: 'too_large' }
        : { ok: true, version: 1, created: true };
    };
    const log = createMemoryLogger();
    const run = uploader(dir, 'f', log, upload);

    await run.pass();
    await writeSpec(dir, 'f', Buffer.alloc(100_000, 0xff));
    await run.pass();
    await writeSpec(dir, 'f', 'text');
    await run.pass();

    expect(calls.map((call) => Buffer.byteLength(call.content, 'utf8'))).toEqual([4, 300_000, 4]);
    expect(calls[2]?.content).toBe('text');
    expect(log.lines.some((line) => line.message === 'thread spec upload refused' && line.level === 'warn')).toBe(true);
  });

  test('branch fix B3: a measured size above the API Int bound is reported without bytes', async () => {
    const dir = await tmp.make('report-bytes-overflow');
    const { calls, report } = spyReport();
    await uploader(dir, 'f', createMemoryLogger(), spyUpload().upload, refusalHost('too-large', 2_147_483_648), report, 'R1').pass();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ jobId: 'job-1', leaseEpoch: 2, repoId: 'R1', reason: 'too_large' });
    expect('bytes' in calls[0]).toBe(false);
  });

  test('branch fix B3: a real 2 GiB spec file is reported without bytes, while the largest Int count is kept', async () => {
    const dir = await tmp.make('report-bytes-real-overflow');
    const path = await writeSpec(dir, 'f', '');
    await truncate(path, 2_147_483_648);
    const tooBig = spyReport();
    await uploader(dir, 'f', createMemoryLogger(), spyUpload().upload, undefined, tooBig.report, 'R1').pass();
    expect(tooBig.calls).toHaveLength(1);
    expect(tooBig.calls[0]).toEqual({ jobId: 'job-1', leaseEpoch: 2, repoId: 'R1', reason: 'too_large' });
    expect('bytes' in tooBig.calls[0]).toBe(false);

    const atBound = spyReport();
    await uploader(dir, 'f', createMemoryLogger(), spyUpload().upload, refusalHost('too-large', 2_147_483_647), atBound.report, 'R1').pass();
    expect(atBound.calls).toEqual([{ jobId: 'job-1', leaseEpoch: 2, repoId: 'R1', reason: 'too_large', bytes: 2_147_483_647 }]);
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


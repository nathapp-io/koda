import { afterAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeTempDirs } from '../../test/helpers/tmp';
import { measureDiskUsage } from './runner-disk-usage';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

describe('runner disk usage (US-008)', () => {
  test('AC-7: sums regular files under <home>/threads and under the workspace root and stamps the measurement', async () => {
    const base = await tmp.make('disk-usage');
    const homeDir = join(base, 'home');
    const workspaceRoot = join(base, 'workspace');
    await mkdir(join(homeDir, 'threads', 't1'), { recursive: true });
    await mkdir(join(workspaceRoot, 'acme', 'app'), { recursive: true });
    await writeFile(join(homeDir, 'threads', 't1', 'meta.json'), 'a'.repeat(100));
    await writeFile(join(workspaceRoot, 'acme', 'app', 'blob.bin'), 'b'.repeat(300));

    const usage = await measureDiskUsage(homeDir, workspaceRoot);

    expect(usage).toMatchObject({ threadsBytes: 100, workspaceBytes: 300 });
    expect(new Date(usage.measuredAt).toISOString()).toBe(usage.measuredAt);
  });

  test('AC-8: does not count the target of a symbolic link and skips a directory it cannot read', async () => {
    const base = await tmp.make('disk-usage-links');
    const homeDir = join(base, 'home');
    const workspaceRoot = join(base, 'workspace');
    const threadsDir = join(homeDir, 'threads');
    const locked = join(threadsDir, 'locked');
    await mkdir(join(threadsDir, 't1'), { recursive: true });
    await mkdir(locked, { recursive: true });
    await mkdir(join(workspaceRoot, 'acme', 'app'), { recursive: true });
    // A file outside both measured roots: only a walk that follows symlinks would reach it.
    await writeFile(join(base, 'outside.bin'), 'o'.repeat(5_000));
    await writeFile(join(threadsDir, 't1', 'meta.json'), 'a'.repeat(100));
    await writeFile(join(locked, 'hidden.bin'), 'h'.repeat(2_000));
    await writeFile(join(workspaceRoot, 'acme', 'app', 'blob.bin'), 'b'.repeat(300));
    await symlink(join(base, 'outside.bin'), join(threadsDir, 't1', 'link.bin'));

    await chmod(locked, 0o000);
    try {
      const usage = await measureDiskUsage(homeDir, workspaceRoot);
      expect(usage).toMatchObject({ threadsBytes: 100, workspaceBytes: 300 });
    } finally {
      await chmod(locked, 0o700);
    }
  });

  test('#702 R-M1: an aborted measurement rejects instead of reporting a partial total', async () => {
    const homeDir = await tmp.make('disk-abort-home');
    const workspaceRoot = await tmp.make('disk-abort-ws');
    const abort = new AbortController();
    abort.abort();
    await expect(measureDiskUsage(homeDir, workspaceRoot, undefined, abort.signal)).rejects.toThrow();
  });
});

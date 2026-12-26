import { afterAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { makeTempDirs } from '../../test/helpers/tmp';
import { jobDirFor } from '../paths/safe-segment';
import { ForgeTokenFiles, LEGACY_TOKEN_FILE, sweepLegacyTokens } from './forge-token-files';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

const uid = process.getuid?.() ?? 0;
const job = (jobId: string, leaseEpoch = 1) => ({ jobId, leaseEpoch });

async function world(runnerId = 'r1') {
  const socketDir = join(await tmp.make('ft'), 's');
  return { socketDir, files: new ForgeTokenFiles({ socketDir, runnerId, uid }) };
}

describe('ForgeTokenFiles', () => {
  test('writes the token into the socket folder, mode 0600, one file per job and lease', async () => {
    const { socketDir, files } = await world();
    const first = await files.write(job('j1'), 'dummy-one');
    const second = await files.write(job('j1', 2), 'dummy-two');
    expect(dirname(first)).toBe(socketDir);
    expect(second).not.toBe(first);
    expect(await readFile(first, 'utf8')).toBe('dummy-one');
    expect((await stat(first)).mode & 0o777).toBe(0o600);
    expect((await stat(socketDir)).mode & 0o777).toBe(0o700);
  });

  test('a rewrite replaces what is there, at 0600, without following a link', async () => {
    const { socketDir, files } = await world();
    const path = await files.write(job('j1'), 'dummy-one');
    await chmod(path, 0o644);
    expect(await files.write(job('j1'), 'dummy-two')).toBe(path);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const elsewhere = join(dirname(socketDir), 'elsewhere');
    await writeFile(elsewhere, 'kept');
    await files.remove(job('j1'));
    await symlink(elsewhere, path);
    await files.write(job('j1'), 'dummy-three');
    expect(await readFile(elsewhere, 'utf8')).toBe('kept');
  });

  test('refuses a socket folder that others can open', async () => {
    const { socketDir, files } = await world();
    await mkdir(socketDir, { mode: 0o755 });
    await chmod(socketDir, 0o755);
    await expect(files.write(job('j1'), 'dummy')).rejects.toThrow('group or others');
    expect(await readdir(socketDir)).toEqual([]);
  });

  test('remove takes this lease\'s file only, and is fine with none', async () => {
    const { socketDir, files } = await world();
    await files.write(job('j1'), 'a');
    const other = await files.write(job('j1', 2), 'b');
    await files.remove(job('j1'));
    await files.remove(job('j1'));
    expect((await readdir(socketDir)).map((name) => join(socketDir, name))).toEqual([other]);
  });

  test('removeAttempts takes the files of this and every earlier lease of the job', async () => {
    const { socketDir, files } = await world();
    for (const epoch of [1, 2, 3]) await files.write(job('j1', epoch), 'a');
    const other = await files.write(job('j2'), 'b');
    await files.removeAttempts(job('j1', 3));
    expect((await readdir(socketDir)).map((name) => join(socketDir, name))).toEqual([other]);
  });

  test('sweep removes the files of jobs no longer run, and leaves another runner\'s and other files', async () => {
    const { socketDir, files } = await world('r1');
    const live = await files.write(job('live'), 'a');
    await files.write(job('done'), 'b');
    await files.write(job('live', 2), 'c');
    const neighbour = await new ForgeTokenFiles({ socketDir, runnerId: 'r2', uid }).write(job('theirs'), 'd');
    await writeFile(join(socketDir, 'a.sock.token'), 'x');
    await files.sweep([job('live')]);
    expect((await readdir(socketDir)).sort()).toEqual([live, neighbour, join(socketDir, 'a.sock.token')].map((path) => path.slice(socketDir.length + 1)).sort());
  });

  test('sweep of a folder that does not exist does nothing', async () => {
    const { files } = await world();
    await files.sweep([]);
  });
});

describe('sweepLegacyTokens', () => {
  test('removes the token file an older runner left in a job directory, except a running job\'s', async () => {
    const workspaceRoot = await tmp.make('ft-ws');
    for (const id of ['live', 'done']) {
      await mkdir(jobDirFor(workspaceRoot, id), { recursive: true });
      await writeFile(join(jobDirFor(workspaceRoot, id), LEGACY_TOKEN_FILE), 'x');
    }
    await sweepLegacyTokens(workspaceRoot, new Set(['live']));
    expect(await readdir(jobDirFor(workspaceRoot, 'done'))).toEqual([]);
    expect(await readdir(jobDirFor(workspaceRoot, 'live'))).toEqual([LEGACY_TOKEN_FILE]);
    await sweepLegacyTokens(join(workspaceRoot, 'absent'), new Set());
  });
});

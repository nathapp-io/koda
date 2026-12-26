import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { makeTempDirs } from '../../test/helpers/tmp';
import { repoProfilesRefusal } from './profile-guard';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

const RESERVED = 'reserved nax profile name in the repository';

async function repo(files: readonly string[] = [], folders: readonly string[] = []): Promise<string> {
  const dir = await tmp.make('pg');
  for (const folder of folders) await mkdir(join(dir, folder), { recursive: true });
  for (const file of files) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), '{}');
  }
  return dir;
}

describe('repoProfilesRefusal', () => {
  test('makes the profiles folder, empty, when the repository has none', async () => {
    for (const dir of [await repo(), await repo(['.nax/config.json'])]) {
      expect(await repoProfilesRefusal(dir)).toBeNull();
      expect(await readdir(join(dir, '.nax', 'profiles'))).toEqual([]);
    }
  });

  test('accepts a repository\'s own profiles of other names', async () => {
    const dir = await repo(['.nax/profiles/fast.json', '.nax/profiles/fast.env', '.nax/profiles/my-koda-job-x.json']);
    expect(await repoProfilesRefusal(dir)).toBeNull();
  });

  test.each([
    '.nax/profiles/koda-job-cjob1.json', '.nax/profiles/koda-job-cjob1.env',
    '.nax/profiles/KODA-Job-other.json', '.nax/profiles/koda-job-',
  ])('refuses %s', async (file) => {
    expect(await repoProfilesRefusal(await repo([file]))).toBe(RESERVED);
  });

  test('refuses a folder or a link of such a name', async () => {
    expect(await repoProfilesRefusal(await repo([], ['.nax/profiles/koda-job-x']))).toBe(RESERVED);
    const dir = await repo([], ['.nax/profiles']);
    await symlink('nowhere', join(dir, '.nax', 'profiles', 'koda-job-x.json'));
    expect(await repoProfilesRefusal(dir)).toBe(RESERVED);
  });

  test.each(['.nax', '.nax/profiles'])('refuses a repository whose %s is a link, and makes nothing through it', async (name) => {
    const dir = await repo();
    const elsewhere = await tmp.make('pg-to');
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await symlink(elsewhere, join(dir, name));
    expect(await repoProfilesRefusal(dir)).toBe(RESERVED);
    expect(await readdir(elsewhere)).toEqual([]);
  });

  test.each(['.nax', '.nax/profiles'])('refuses when %s is a file: the folder cannot be made', async (name) => {
    const dir = await repo([name]);
    expect(await repoProfilesRefusal(dir)).toBe('sandbox rules not applied');
    expect((await stat(join(dir, name))).isFile()).toBe(true);
  });
});

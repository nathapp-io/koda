import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { makeTempDirs } from '../../test/helpers/tmp';
import { runnerPrivatePaths } from './private-paths';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

const FILES = ['identity.json', 'journal.db', 'runner.log', 'run-service.sh'];
const FOLDERS = ['workspace', 'threads', 'skills', 'project-code', 'thread-records', 'private', '.phase-mirrors'];

async function makeHome(home: string): Promise<string> {
  await mkdir(home, { recursive: true });
  for (const file of FILES) await writeFile(join(home, file), 'x');
  for (const folder of FOLDERS) await mkdir(join(home, folder), { recursive: true });
  return home;
}

async function world() {
  const base = await realpath(await tmp.make('private'));
  const home = await makeHome(join(base, 'root', 'home'));
  const socketDir = join(base, 'sockets');
  await mkdir(socketDir, { mode: 0o700 });
  const naxHome = join(base, 'nax');
  // Where a neighbour that names no folder keeps them: never the real ones of this machine.
  const neighbourDefaults = { socketDir: join(base, 'default-sockets'), naxHome: join(base, 'default-nax') };
  const warnings: string[] = [];
  const list = (over: Partial<Parameters<typeof runnerPrivatePaths>[0]> = {}) =>
    runnerPrivatePaths({ homeDir: home, socketDir, naxHome, neighbourDefaults, workspaceRoot: join(home, 'workspace'), warn: (message) => warnings.push(message), ...over });
  return { base, home, socketDir, naxHome, neighbourDefaults, list, warnings };
}

const privateOf = (home: string): string[] => [...FILES, 'thread-records', 'private', '.phase-mirrors'].map((name) => join(home, name));
/** The nax profiles of this runner, which the fixture keeps outside its home. */
const profilesOf = (base: string): string => join(base, 'nax', 'profiles');
const sorted = (paths: readonly string[]): string[] => [...paths].sort();

describe('runnerPrivatePaths', () => {
  test('lists the home\'s own files and folders and the socket folder, not the folders worktrees live in', async () => {
    const w = await world();
    expect(sorted(await w.list())).toEqual(sorted([...privateOf(w.home), w.socketDir, profilesOf(w.base)]));
  });

  test('lists a runner home beside this one as a whole', async () => {
    const w = await world();
    const sibling = await makeHome(join(dirname(w.home), 'home-test'));
    await mkdir(join(sibling, 'threads', 't1', 'transcript'), { recursive: true });
    expect(sorted(await w.list())).toEqual(sorted([...privateOf(w.home), sibling, w.socketDir, profilesOf(w.base)]));
  });

  test('a home beside this one that holds the workspace root or the socket folder is listed entry by entry', async () => {
    const w = await world();
    const sibling = await makeHome(join(dirname(w.home), 'home-test'));
    const workspaceRoot = join(sibling, 'checkouts');
    await mkdir(workspaceRoot);
    expect(sorted(await w.list({ workspaceRoot }))).toEqual(sorted([...privateOf(w.home), ...privateOf(sibling), w.socketDir, profilesOf(w.base)]));
    const socketDir = join(sibling, 'sockets');
    await mkdir(socketDir);
    const paths = await w.list({ socketDir });
    expect(paths).not.toContain(sibling);
    expect(paths).toContain(join(sibling, 'identity.json'));
    expect(paths).toContain(socketDir);
  });

  test('makes the thread record folder, so that records written later are covered', async () => {
    const w = await world();
    await rm(join(w.home, 'thread-records'), { recursive: true });
    expect(await w.list()).toContain(join(w.home, 'thread-records'));
    expect((await stat(join(w.home, 'thread-records'))).mode & 0o777).toBe(0o700);
  });

  test.each(['workspace', ''])('the mirrors of PHASE jobs are private, with the workspace at "%s"', async (folder) => {
    const w = await world();
    // Made by the first listing, so that a job which started before any phase has it closed too.
    await rm(join(w.home, '.phase-mirrors'), { recursive: true });
    const listed = await w.list({ workspaceRoot: join(w.home, folder) });
    expect(listed).toContain(join(w.home, '.phase-mirrors'));
    expect((await stat(join(w.home, '.phase-mirrors'))).mode & 0o777).toBe(0o700);
  });

  test.each(['workspace', ''])('the clones of PHASE jobs stay readable, with the workspace at "%s"', async (folder) => {
    const w = await world();
    const workspaceRoot = join(w.home, folder);
    await mkdir(join(workspaceRoot, '.phase', 'cjob1'), { recursive: true });
    expect((await w.list({ workspaceRoot })).filter((path) => path.includes('.phase/'))).toEqual([]);
    expect(await w.list({ workspaceRoot })).not.toContain(join(workspaceRoot, '.phase'));
  });

  test('the list is as long with 2000 threads as with 5', async () => {
    const lengths: number[] = [];
    for (const count of [5, 2000]) {
      const w = await world();
      for (let i = 0; i < count; i += 1) {
        await mkdir(join(w.home, 'threads', `t${i}`, 'wt'), { recursive: true });
        await mkdir(join(w.home, 'thread-records', `t${i}`, 'transcript'), { recursive: true });
      }
      lengths.push((await w.list()).length);
    }
    expect(lengths[1]).toBe(lengths[0] as number);
  }, 30_000);

  /** A record still inside a thread folder, beside the folder's checkout. */
  async function unmovedThread(home: string): Promise<string[]> {
    const dir = join(home, 'threads', 't1');
    await mkdir(join(dir, 'wt'), { recursive: true });
    await mkdir(join(dir, 'transcript'), { recursive: true });
    await writeFile(join(dir, 'thread.json'), '{}');
    await writeFile(join(dir, 'thread.json.1.x.tmp'), '{}');
    return ['transcript', 'thread.json', 'thread.json.1.x.tmp'].map((name) => join(dir, name));
  }

  test('lists the records still inside a thread folder', async () => {
    const w = await world();
    const records = await unmovedThread(w.home);
    expect(sorted(await w.list())).toEqual(sorted([...privateOf(w.home), ...records, w.socketDir, profilesOf(w.base)]));
  });

  test('lists them in a neighbouring home listed entry by entry, with its record folder when it has one', async () => {
    const w = await world();
    const sibling = await makeHome(join(dirname(w.home), 'home-test'));
    const records = await unmovedThread(sibling);
    const workspaceRoot = join(sibling, 'checkouts');
    await mkdir(workspaceRoot);
    expect(sorted(await w.list({ workspaceRoot }))).toEqual(sorted([...privateOf(w.home), ...privateOf(sibling), ...records, w.socketDir, profilesOf(w.base)]));
    await rm(join(sibling, 'thread-records'), { recursive: true });
    expect(await w.list({ workspaceRoot })).not.toContain(join(sibling, 'thread-records'));
    await expect(stat(join(sibling, 'thread-records'))).rejects.toThrow();
  });

  test('does not list what a linked record leads to when that holds folders commands work in', async () => {
    const w = await world();
    const dir = join(w.home, 'threads', 't1');
    await mkdir(dir, { recursive: true });
    await symlink(w.home, join(dir, 'transcript'));
    await symlink(dirname(w.home), join(dir, 'thread.json'));
    expect(sorted(await w.list())).toEqual(sorted([...privateOf(w.home), w.socketDir, profilesOf(w.base)]));
  });

  test('lists nothing of a neighbouring folder that is no runner home', async () => {
    const w = await world();
    const other = join(dirname(w.home), 'other');
    await mkdir(other);
    await writeFile(join(other, 'notes.txt'), 'x');
    expect(sorted(await w.list())).toEqual(sorted([...privateOf(w.home), w.socketDir, profilesOf(w.base)]));
  });

  test('answers resolved paths for a linked home with a space in its path', async () => {
    const w = await world();
    const real = await makeHome(join(w.base, 'a space', 'real home'));
    const link = join(w.base, 'a link');
    await symlink(real, link);
    expect(sorted(await w.list({ homeDir: link, workspaceRoot: join(link, 'workspace') }))).toEqual(sorted([...privateOf(real), w.socketDir, profilesOf(w.base)]));
  });

  test('leaves out a socket folder that does not exist yet, and a dangling link', async () => {
    const w = await world();
    await symlink(join(w.base, 'gone'), join(w.home, 'dangling'));
    expect(sorted(await w.list({ socketDir: join(w.base, 'none') }))).toEqual(sorted([...privateOf(w.home), profilesOf(w.base)]));
  });

  test('never lists a folder of the home that holds the workspace root', async () => {
    const w = await world();
    const workspaceRoot = join(w.home, 'data', 'deep', 'checkouts');
    await mkdir(workspaceRoot, { recursive: true });
    await writeFile(join(w.home, 'data', 'secret'), 'x');
    await mkdir(join(w.home, 'data', 'deep', 'beside'));
    const paths = await w.list({ workspaceRoot });
    expect(sorted(paths)).toEqual(sorted([...privateOf(w.home), join(w.home, 'data', 'secret'), join(w.home, 'data', 'deep', 'beside'), w.socketDir, profilesOf(w.base)]));
  });

  test('lists only files and private/ when the home is the workspace root itself', async () => {
    const w = await world();
    await mkdir(join(w.home, 'acme'));
    await mkdir(join(w.home, '.jobs'));
    expect(sorted(await w.list({ workspaceRoot: w.home }))).toEqual(sorted([...privateOf(w.home), w.socketDir, profilesOf(w.base)]));
  });

  test('never lists what a link leads to when that holds the socket folder or lies in a worktree folder', async () => {
    const w = await world();
    await symlink(w.base, join(w.home, 'up'));
    await symlink(join(w.home, 'threads'), join(w.home, 'linked-threads'));
    expect(sorted(await w.list())).toEqual(sorted([...privateOf(w.home), w.socketDir, profilesOf(w.base)]));
  });

  test('lists a nax home inside the runner home', async () => {
    const w = await world();
    await mkdir(join(w.home, 'nax'));
    expect(await w.list()).toContain(join(w.home, 'nax'));
  });

  test('leaves out what the sandbox cannot name literally, with one warning that names it', async () => {
    const w = await world();
    await writeFile(join(w.home, 'notes [old]'), 'x');
    await writeFile(join(w.base, 'kept {1}'), 'x');
    await symlink(join(w.base, 'kept {1}'), join(w.home, 'clean-link'));
    expect(sorted(await w.list())).toEqual(sorted([...privateOf(w.home), w.socketDir, profilesOf(w.base)]));
    expect(w.warnings).toHaveLength(1);
    expect(w.warnings[0]).toContain(join(w.home, 'notes [old]'));
    expect(w.warnings[0]).toContain(join(w.base, 'kept {1}'));
  });

  test('warns of nothing when everything can be named', async () => {
    const w = await world();
    await w.list();
    expect(w.warnings).toEqual([]);
  });

  test('fails for a home the sandbox cannot name literally', async () => {
    const w = await world();
    const home = await makeHome(join(w.base, 'runner{1}', 'home'));
    await expect(w.list({ homeDir: home, workspaceRoot: join(home, 'workspace') })).rejects.toThrow('sandbox rules not readable');
  });

  test('fails for a runner home beside it that the sandbox cannot name literally', async () => {
    const w = await world();
    await makeHome(join(dirname(w.home), 'home[2]'));
    await expect(w.list()).rejects.toThrow('sandbox rules not readable');
  });

  test('never lists a socket folder that holds one of the home\'s open folders', async () => {
    const w = await world();
    for (const socketDir of [w.home, join(w.home, 'threads'), join(w.home, 'skills')]) {
      expect(await w.list({ socketDir, workspaceRoot: join(w.base, 'elsewhere') })).not.toContain(socketDir);
    }
    expect(w.warnings).toHaveLength(3);
  });
});

describe('the nax profiles of this runner', () => {
  test('are private, and there before the first one is written', async () => {
    const w = await world();
    expect(await w.list()).toContain(join(w.naxHome, 'profiles'));
    expect((await stat(join(w.naxHome, 'profiles'))).isDirectory()).toBe(true);
  });

  test('are not listed twice when the nax home is in the runner home', async () => {
    const w = await world();
    const paths = await w.list({ naxHome: join(w.home, 'private', 'nax') });
    expect(paths.filter((path) => path.startsWith(join(w.home, 'private')))).toEqual([join(w.home, 'private')]);
  });

  test('stay readable, with one warning, where listing them would close a folder commands work in', async () => {
    const w = await world();
    const naxHome = join(w.base, 'nax');
    const workspaceRoot = join(naxHome, 'profiles', 'work');
    await mkdir(workspaceRoot, { recursive: true });
    expect(await w.list({ workspaceRoot })).not.toContain(join(naxHome, 'profiles'));
    expect(w.warnings).toHaveLength(1);
  });
});

describe('what a runner home beside this one keeps elsewhere', () => {
  /** A neighbouring home whose `runner.json` holds `config`, or that text. */
  async function neighbour(w: { home: string }, config: Record<string, unknown> | string): Promise<string> {
    const home = await makeHome(join(dirname(w.home), 'home-test'));
    await writeFile(join(home, 'runner.json'), typeof config === 'string' ? config : JSON.stringify(config));
    return home;
  }

  async function naxHomeAt(path: string): Promise<string> {
    await mkdir(join(path, 'profiles'), { recursive: true });
    for (const name of ['credentials.json', 'credentials.json.lock', 'config.json']) await writeFile(join(path, name), 'x');
    return path;
  }

  const beside = (paths: readonly string[], folder: string): string[] => paths.filter((path) => path.startsWith(`${folder}/`)).sort();

  test('lists its socket folder, its nax credentials and its nax profiles', async () => {
    const w = await world();
    const naxHome = await naxHomeAt(join(w.base, 'other-nax'));
    const socketDir = join(w.base, 'other-sockets');
    await mkdir(socketDir);
    await neighbour(w, { socketDir, naxHome });
    const paths = await w.list();
    expect(paths).toContain(socketDir);
    expect(beside(paths, naxHome)).toEqual(['credentials.json', 'credentials.json.lock', 'profiles'].map((name) => join(naxHome, name)));
    expect(w.warnings).toEqual([]);
  });

  test('lists nothing for folders that are not set or do not exist', async () => {
    const w = await world();
    const before = await w.list();
    const home = await neighbour(w, { socketDir: join(w.base, 'absent'), naxHome: join(w.base, 'absent-nax') });
    expect(sorted(await w.list())).toEqual(sorted([...before, home]));
    await writeFile(join(home, 'runner.json'), '{}');
    expect(sorted(await w.list())).toEqual(sorted([...before, home]));
    await rm(join(home, 'runner.json'));
    expect(sorted(await w.list())).toEqual(sorted([...before, home]));
    expect(w.warnings).toEqual([]);
  });

  /** The default folders, as a runner that names none has them. */
  async function makeDefaults(w: { neighbourDefaults: { socketDir: string; naxHome: string } }): Promise<string[]> {
    const { socketDir, naxHome } = w.neighbourDefaults;
    await mkdir(socketDir, { recursive: true });
    await naxHomeAt(naxHome);
    return [socketDir, ...['credentials.json', 'credentials.json.lock', 'profiles'].map((name) => join(naxHome, name))];
  }

  test.each([
    ['names neither folder', '{}'],
    ['holds something else for them', JSON.stringify({ socketDir: 'relative', naxHome: 7 })],
  ])('lists the default folders when its runner.json %s', async (_name, text) => {
    const w = await world();
    const defaults = await makeDefaults(w);
    await neighbour(w, text);
    const paths = await w.list();
    for (const path of defaults) expect(paths).toContain(path);
    expect(w.warnings).toEqual([]);
  });

  test('lists the default folders of one without a runner.json, and of one that cannot be read, which is warned about', async () => {
    const w = await world();
    const defaults = await makeDefaults(w);
    const home = await makeHome(join(dirname(w.home), 'home-test'));
    for (const path of defaults) expect(await w.list()).toContain(path);
    expect(w.warnings).toEqual([]);
    await writeFile(join(home, 'runner.json'), '{');
    const paths = await w.list();
    for (const path of defaults) expect(paths).toContain(path);
    expect(w.warnings).toHaveLength(1);
  });

  test('takes a named folder in place of its default, and makes nothing in a neighbour', async () => {
    const w = await world();
    const defaults = await makeDefaults(w);
    const naxHome = join(w.base, 'named-nax');
    await mkdir(naxHome);
    await neighbour(w, { naxHome });
    const paths = await w.list();
    expect(paths).toContain(defaults[0]);
    expect(paths.filter((path) => path.startsWith(`${w.neighbourDefaults.naxHome}/`))).toEqual([]);
    expect(await readdir(naxHome)).toEqual([]);
  });

  test('lists no default folders without a neighbour', async () => {
    const w = await world();
    const defaults = await makeDefaults(w);
    const paths = await w.list();
    for (const path of defaults) expect(paths).not.toContain(path);
  });

  test('never lists a path that holds this runner\'s workspace root or open folders', async () => {
    const w = await world();
    const shared = join(w.base, 'shared');
    const workspaceRoot = join(shared, 'ws');
    await mkdir(workspaceRoot, { recursive: true });
    await mkdir(join(shared, 'profiles'));
    await neighbour(w, { socketDir: shared, naxHome: shared });
    const paths = await w.list({ workspaceRoot });
    expect(paths).not.toContain(shared);
    expect(paths).toContain(join(shared, 'profiles'));
    await neighbour(w, { socketDir: w.home, naxHome: join(w.base, 'nax') });
    expect(await w.list()).not.toContain(w.home);
  });

  test.each(['{', 'null'])('warns once about a runner.json that holds %s', async (text) => {
    const w = await world();
    const home = await neighbour(w, text);
    expect(await w.list()).toContain(home);
    expect(w.warnings).toHaveLength(1);
    expect(w.warnings[0]).toContain(join(home, 'runner.json'));
  });

  test('warns once about a runner.json that cannot be read', async () => {
    const w = await world();
    const home = await makeHome(join(dirname(w.home), 'home-test'));
    await mkdir(join(home, 'runner.json'));
    await w.list();
    expect(w.warnings).toHaveLength(1);
  });
});

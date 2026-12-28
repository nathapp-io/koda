import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { git as sh, isolateGit, makeOrigin } from '../../../test/helpers/git-fixture';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { withEnv } from '../../../test/helpers/with-env';
import { createGit, type Git, type GitOptions } from '../git';
import { pushPhase } from './phase-push';
import { sweepNoConfigFolders, withRemote, type PhaseRemote } from './phase-remote';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const URL_OVER_HTTP = 'http://remote.koda.invalid/app.git';
const ensure = async (dir: string): Promise<string> => { await mkdir(dir, { recursive: true }); return dir; };
const PROXY = 'http://someone:placeholder-pass@127.0.0.1:9';
const AWKWARD = ' spaced "quoted" back\\slash #hash ;semi\ttab end\\';

/** A user's HOME with a git config, and an empty mirror. */
async function world(settings: Readonly<Record<string, string>>) {
  const base = await tmp.make('phase-remote');
  const home = join(base, 'home');
  const mirrorDir = join(base, 'mirrors', 'm');
  await mkdir(home);
  await mkdir(mirrorDir, { recursive: true });
  await sh(mirrorDir, 'init', '-q', '--bare');
  for (const [key, value] of Object.entries(settings)) await sh(base, 'config', '--file', join(home, '.gitconfig'), key, value);
  const calls: { args: readonly string[]; options: GitOptions }[] = [];
  const real = createGit();
  const git: Git = {
    run: (args, options) => { calls.push({ args, options }); return real.run(args, options); },
    ok: (args, options) => { calls.push({ args, options }); return real.ok(args, options); },
  };
  const remote: PhaseRemote = { git, mirrorDir, cloneUrl: URL_OVER_HTTP, allowLocalCloneUrls: true };
  const asUser = (fn: () => Promise<void>) => withEnv({
    HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: undefined,
    http_proxy: undefined, HTTP_PROXY: undefined, no_proxy: undefined, NO_PROXY: undefined,
  }, fn);
  return { base, home, mirrorDir, calls, remote, asUser };
}

/** What git reads for `key` in the environment of a remote call. */
const readBack = (remote: PhaseRemote, key: string): Promise<string> =>
  withRemote(remote, async (run) => (await run(['config', '--get', key])).stdout.replace(/\n$/, ''));

describe('withRemote and the settings it keeps', () => {
  test('no argv of any git call of a push holds the proxy URL', async () => {
    const w = await world({ 'http.proxy': PROXY });
    const origin = await makeOrigin(w.base, 'origin', { files: { 'README.md': 'x\n' } });
    const work = join(w.base, 'work');
    await sh(w.base, 'clone', '-q', origin.url, work);
    const gatedSha = await sh(work, 'rev-parse', 'HEAD');
    await sh(w.mirrorDir, 'fetch', '-q', work, 'HEAD');
    await sh(w.mirrorDir, 'update-ref', 'refs/koda/gated', gatedSha);
    await w.asUser(async () => {
      await pushPhase({
        ...w.remote, gatedSha, branch: 'mission/demo', defaultBranch: 'main', credentialHelper: null, sleep: async () => undefined,
      });
    });
    expect(w.calls.some(({ args }) => args[0] === 'push')).toBe(true);
    expect(w.calls.flatMap(({ args }) => args).filter((arg) => arg.includes('placeholder-pass'))).toEqual([]);
  });

  test('git reads the values back exactly, from a 0600 file that is also the HOME file git 2.30 reads', async () => {
    const w = await world({ 'http.proxy': AWKWARD, 'http.sslCAInfo': '/ca dir/a "b" #c.pem', 'http.sslCAPath': '/ca;dir\\x' });
    await w.asUser(async () => {
      expect(await readBack(w.remote, 'http.proxy')).toBe(AWKWARD);
      expect(await readBack(w.remote, 'http.sslCAInfo')).toBe('/ca dir/a "b" #c.pem');
      expect(await readBack(w.remote, 'http.sslCAPath')).toBe('/ca;dir\\x');
      await withRemote(w.remote, async (run) => {
        await run(['rev-parse', '--git-dir']);
        const env = w.calls.at(-1)?.options.env ?? {};
        const file = join(env['HOME'] ?? '', '.gitconfig');
        expect(env['GIT_CONFIG_GLOBAL']).toBe(file);
        expect((await stat(file)).mode & 0o777).toBe(0o600);
        expect(await readFile(file, 'utf8')).toContain('[http]');
      });
    });
  });

  test.each([['a line break', '\n'], ['a carriage return', '\r'], ['a NUL', '\0']])('a value with %s adds no setting', async (_label, separator) => {
    const w = await world({});
    const value = `x${separator}[url "file:///elsewhere"]${separator}\tinsteadOf = ${URL_OVER_HTTP}`;
    const remote: PhaseRemote = { ...w.remote, settings: [['proxy', value], ['sslCAPath', '/ca']] };
    const listed = await withRemote(remote, async (run) => (await run(['config', '--global', '--list'])).stdout);
    expect(listed).toBe('http.sslcapath=/ca\n');
  });

  test('a rewrite in the user config still has no effect', async () => {
    const w = await world({ 'http.proxy': PROXY, 'url.file:///elsewhere.insteadOf': URL_OVER_HTTP });
    await w.asUser(async () => {
      expect(await withRemote(w.remote, async (run) => (await run(['ls-remote', '--get-url', URL_OVER_HTTP])).stdout.trim())).toBe(URL_OVER_HTTP);
    });
  });
});

describe('sweepNoConfigFolders', () => {
  test('removes the folders a killed daemon left, and nothing else, following no link', async () => {
    const root = await tmp.make('phase-remote-sweep');
    const mirrors = join(root, 'mirrors');
    const outside = join(root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'kept'), 'x');
    const left = await mkdtemp(join(await ensure(mirrors), '.no-config-'));
    await writeFile(join(left, '.gitconfig'), '[http]\n');
    await symlink(outside, join(left, 'link'));
    await symlink(outside, join(mirrors, '.no-config-Link01'));
    await ensure(join(mirrors, '.no-config-not-a-name-of-ours'));
    await ensure(join(mirrors, '.trash'));
    await writeFile(join(mirrors, '.no-config-File01'), 'x');
    const warned: string[] = [];
    await sweepNoConfigFolders(mirrors, (message) => warned.push(message));
    expect((await readdir(mirrors)).sort()).toEqual(['.no-config-File01', '.no-config-Link01', '.no-config-not-a-name-of-ours', '.trash']);
    expect(await readdir(outside)).toEqual(['kept']);
    expect(warned).toEqual([]);
  });

  test('a root that is missing or a link is left alone', async () => {
    const root = await tmp.make('phase-remote-sweep-link');
    const target = await ensure(join(root, 'target', '.no-config-Abc123'));
    await symlink(join(root, 'target'), join(root, 'link'));
    const warned: string[] = [];
    await sweepNoConfigFolders(join(root, 'link'), (message) => warned.push(message));
    await sweepNoConfigFolders(join(root, 'absent'), (message) => warned.push(message));
    expect((await stat(target)).isDirectory()).toBe(true);
    expect(warned).toEqual([]);
  });

  test('a folder that cannot be removed is a warning', async () => {
    const mirrors = await tmp.make('phase-remote-sweep-fail');
    const held = await ensure(join(mirrors, '.no-config-Abc123', 'locked'));
    await writeFile(join(held, 'f'), 'x');
    await chmod(held, 0o500);
    const warned: string[] = [];
    try {
      await sweepNoConfigFolders(mirrors, (message) => warned.push(message));
    } finally {
      await chmod(held, 0o700);
    }
    expect(warned).toHaveLength(1);
  });
});

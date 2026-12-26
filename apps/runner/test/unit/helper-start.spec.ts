import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { CredentialServer, type CredentialReply } from '../../src/credentials/cred-server';
import { helperValue, writeShims } from '../../src/credentials/job-files';
import { PROVIDER_CRED_SOCKET_ENV } from '../../src/credentials/provider-cred';
import { helperCommand } from '../../src/self-command';
import { isolateGit } from '../helpers/git-fixture';
import { isNaxSandboxed } from '../helpers/test-environment';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const MAIN = join(import.meta.dir, '..', '..', 'src', 'main.ts');
const SELF = helperCommand(process.execPath, MAIN);
const REPLY: CredentialReply = { ok: true, username: 'x-access-token', token: 'ghs_cli', expiresAt: '2099-01-01T00:00:00Z', protocol: 'https', host: 'github.com' };
const ASK = '{"version":1,"providerId":"openrouter"}';

/**
 * A folder with Bun settings of its own: a preload that leaves a marker, and an `.env` that sets a variable of its own
 * and the provider-key socket variable, naming a socket nothing listens on.
 */
async function clone() {
  const dir = await tmp.make('helper-clone');
  const marker = join(dir, 'marker');
  await writeFile(join(dir, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
  await writeFile(join(dir, 'preload.ts'), `await Bun.write(${JSON.stringify(marker)}, 'loaded');\n`);
  await writeFile(join(dir, '.env'), `FROM_ENV_FILE=yes\n${PROVIDER_CRED_SOCKET_ENV}=${join(dir, 'gone.sock')}\n`);
  return { dir, loaded: () => Bun.file(marker).exists() };
}

async function run(argv: readonly string[], cwd: string, opts: { stdin?: string; path?: string } = {}) {
  const { [PROVIDER_CRED_SOCKET_ENV]: _socket, FROM_ENV_FILE: _variable, ...env } = process.env;
  const proc = Bun.spawn([...argv], {
    cwd, stdout: 'pipe', stderr: 'pipe',
    stdin: opts.stdin === undefined ? 'ignore' : new TextEncoder().encode(opts.stdin),
    env: { ...env, ...(opts.path === undefined ? {} : { PATH: opts.path }) },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

// The nax sandbox withholds real sockets.
describe.skipIf(isNaxSandboxed())('the runner\'s helpers, started in a folder with Bun settings of its own', () => {
  test('the folder\'s settings are read by a bun that is not told otherwise', async () => {
    const folder = await clone();
    await run([process.execPath, MAIN, 'provider-cred', 'get'], folder.dir, { stdin: ASK });
    expect(await folder.loaded()).toBe(true);
  });

  test('git-cred, run by git, reads neither and answers', async () => {
    const folder = await clone();
    const sock = join(await tmp.make('hs'), 'c.sock');
    const server = await CredentialServer.listen(sock, async () => REPLY);
    try {
      const helper = `credential.helper=${helperValue(SELF, sock)}`;
      const out = await run(['git', '-c', 'credential.helper=', '-c', helper, 'credential', 'fill'], folder.dir, { stdin: 'protocol=https\nhost=github.com\n\n' });
      expect(out.code).toBe(0);
      expect(out.stdout).toContain('password=ghs_cli\n');
      expect(await folder.loaded()).toBe(false);
    } finally {
      await server.close();
    }
  });

  test('provider-cred reads neither: no socket variable from .env, and it answers', async () => {
    const folder = await clone();
    const out = await run([...SELF, 'provider-cred', 'get'], folder.dir, { stdin: ASK });
    expect(out).toEqual({ code: 0, stdout: '{"version":1,"decline":true}\n', stderr: '' });
    expect(await folder.loaded()).toBe(false);
  });

  test('provider-cred still asks the socket it is given', async () => {
    const folder = await clone();
    const sock = join(await tmp.make('hs'), 'p.sock');
    let calls = 0;
    const server = await CredentialServer.listenProviderKeys(sock, async () => { calls += 1; return { ok: false, reason: 'none' }; });
    try {
      const out = await run([...SELF, 'provider-cred', '--socket', sock, 'get'], folder.dir, { stdin: ASK });
      expect(out).toEqual({ code: 0, stdout: '{"version":1,"decline":true}\n', stderr: '' });
      expect(calls).toBe(1);
      expect(await folder.loaded()).toBe(false);
    } finally {
      await server.close();
    }
  });

  test('a gh shim reads neither, and gh gets the token and every argument', async () => {
    const folder = await clone();
    const base = await tmp.make('hs');
    const binDir = join(base, 'bin');
    const toolDir = join(base, 'tools');
    const sock = join(base, 'c.sock');
    await mkdir(toolDir);
    await writeFile(join(toolDir, 'gh'), '#!/bin/sh\necho "token=$GH_TOKEN variable=${FROM_ENV_FILE:-unset} args=$*"\n');
    await chmod(join(toolDir, 'gh'), 0o755);
    const server = await CredentialServer.listen(sock, async () => REPLY);
    try {
      await writeShims(binDir, SELF, sock);
      const out = await run([join(binDir, 'gh'), 'pr', 'list'], folder.dir, { path: [binDir, toolDir, process.env['PATH'] ?? ''].join(delimiter) });
      expect(out).toEqual({ code: 0, stdout: 'token=ghs_cli variable=unset args=pr list\n', stderr: '' });
      expect(await folder.loaded()).toBe(false);
    } finally {
      await server.close();
    }
  });
});

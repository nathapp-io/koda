
// apps/runner/test/unit/cred-server.spec.ts
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import * as fsPromises from 'node:fs/promises';
import { chmod, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { CredentialServer, MAX_REQUEST_BYTES, type CredentialReply } from '../../src/credentials/cred-server';
import { MAX_SOCKET_PATH_BYTES, SocketDirError, defaultSocketDir, ensureSocketDir, socketPathFor } from '../../src/credentials/socket-dir';
import { newSocketToken, readSocketToken, tokenPathFor } from '../../src/credentials/socket-token';
import { isNaxSandboxed } from '../helpers/test-environment';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());
const uid = process.getuid?.() ?? 0;
const TOKEN: CredentialReply = { ok: true, username: 'x-access-token', token: 'ghs_t', expiresAt: '2099-01-01T00:00:00Z', protocol: 'https', host: 'github.com' };

/** A raw client: send `line` under the socket's token, collect everything until the server closes. */
async function ask(path: string, line: string): Promise<string> {
  return send(path, `${await readSocketToken(path)} ${line}`);
}

/** The same client, sending exactly `line`. */
function send(path: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let out = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(line));
    socket.on('data', (chunk: string) => { out += chunk; });
    socket.on('end', () => resolve(out));
    socket.on('error', reject);
  });
}

describe('socket directory (D78)', () => {
  test('defaults to /tmp/koda-runner-<uid>', () => {
    expect(defaultSocketDir(501)).toBe('/tmp/koda-runner-501');
  });
  test('socket paths are 16 hex characters per (runner, job, epoch) and differ by each', () => {
    const a = socketPathFor('/s', 'r1', 'j1', 1);
    expect(a).toMatch(/^\/s\/[0-9a-f]{16}\.sock$/);
    expect(socketPathFor('/s', 'r1', 'j1', 1)).toBe(a);
    expect(socketPathFor('/s', 'r1', 'j1', 2)).not.toBe(a);
    expect(socketPathFor('/s', 'r2', 'j1', 1)).not.toBe(a);
  });
  test('an absent directory is created with mode 0700', async () => {
    const dir = join(await tmp.make('sd'), 'socks');
    await ensureSocketDir(dir, uid);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });
  test('Review focus 5: a group- or world-accessible directory is refused', async () => {
    const dir = join(await tmp.make('sd'), 'open');
    await mkdir(dir, { mode: 0o700 });
    await chmod(dir, 0o755);
    await expect(ensureSocketDir(dir, uid)).rejects.toThrow(SocketDirError);
  });
  test('Review focus 5: a symlink is refused even when it points at a good directory', async () => {
    const base = await tmp.make('sd');
    const real = join(base, 'real');
    await mkdir(real, { mode: 0o700 });
    await symlink(real, join(base, 'link'));
    await expect(ensureSocketDir(join(base, 'link'), uid)).rejects.toThrow(/not a link/);
  });
  test('a directory owned by another uid is refused', async () => {
    const dir = join(await tmp.make('sd'), 'mine');
    await ensureSocketDir(dir, uid);
    await expect(ensureSocketDir(dir, uid + 1)).rejects.toThrow(/owned by uid/);
  });
  test('a relative or too-long directory is refused', async () => {
    await expect(ensureSocketDir('socks', uid)).rejects.toThrow(/absolute/);
    const long = join(await tmp.make('sd'), 'x'.repeat(MAX_SOCKET_PATH_BYTES));
    await expect(ensureSocketDir(long, uid)).rejects.toThrow(/too long/);
  });
  test('a plain file at the path is refused', async () => {
    const file = join(await tmp.make('sd'), 'file');
    await writeFile(file, '');
    await expect(ensureSocketDir(file, uid)).rejects.toThrow(SocketDirError);
  });
  test('a plain file as a parent component is refused as a SocketDirError, not a raw ENOTDIR', async () => {
    const base = await tmp.make('sd');
    const file = join(base, 'file');
    await writeFile(file, '');
    await expect(ensureSocketDir(join(file, 'socks'), uid)).rejects.toThrow(SocketDirError);
  });
});

// The nax sandbox withholds real sockets or process inspection.
describe.skipIf(isNaxSandboxed())('CredentialServer (D79)', () => {
  const socketIn = async (): Promise<string> => join(await tmp.make('cs'), 'c.sock');

  test('answers `get` with one JSON line, and the socket file is mode 0600', async () => {
    const path = await socketIn();
    const server = await CredentialServer.listen(path, async () => TOKEN);
    try {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await ask(path, 'get\n'))).toEqual(TOKEN);
    } finally {
      await server.close();
    }
  });
  test('any other line, or a line over the limit without a newline, is a bad request', async () => {
    const path = await socketIn();
    const server = await CredentialServer.listen(path, async () => TOKEN);
    try {
      expect(JSON.parse(await ask(path, 'store\n'))).toEqual({ ok: false, reason: 'bad request' });
      expect(JSON.parse(await send(path, 'g'.repeat(MAX_REQUEST_BYTES + 1)))).toEqual({ ok: false, reason: 'bad request' });
      expect(JSON.parse(await send(path, 'ß'.repeat(MAX_REQUEST_BYTES / 2 + 1)))).toEqual({ ok: false, reason: 'bad request' });   // over in bytes, not in chars
    } finally {
      await server.close();
    }
  });
  test('a provider that throws answers `error` and never leaks the message', async () => {
    const path = await socketIn();
    const server = await CredentialServer.listen(path, async () => { throw new Error('ghs_secret in a message'); });
    try {
      expect(JSON.parse(await ask(path, 'get\n'))).toEqual({ ok: false, reason: 'error' });
    } finally {
      await server.close();
    }
  });
  test('Review focus 3: a stale file at the path (a daemon that died) is replaced', async () => {
    const path = await socketIn();
    await writeFile(path, 'stale');
    const server = await CredentialServer.listen(path, async () => TOKEN);
    try {
      expect(JSON.parse(await ask(path, 'get\n'))).toEqual(TOKEN);
    } finally {
      await server.close();
    }
  });
  test('close leaves alone a socket file that a newer server took over (a restarted daemon on the same path)', async () => {
    const path = await socketIn();
    const old = await CredentialServer.listen(path, async () => ({ ok: false, reason: 'old' }));
    const fresh = await CredentialServer.listen(path, async () => TOKEN);   // removes the old file, listens anew
    try {
      await old.close();
      expect(JSON.parse(await ask(path, 'get\n'))).toEqual(TOKEN);
    } finally {
      await fresh.close();
    }
  });
  test('close removes the socket file and does not wait for a reply that never comes', async () => {
    const path = await socketIn();
    const server = await CredentialServer.listen(path, () => new Promise<CredentialReply>(() => undefined));
    const pending = ask(path, 'get\n').catch(() => 'closed');
    await Bun.sleep(20);
    await server.close();
    expect(['', 'closed']).toContain(await pending);   // FIN or reset, depending on timing; never a reply
    await expect(stat(path)).rejects.toThrow();
  });
});

// The nax sandbox withholds real sockets or process inspection.
describe.skipIf(isNaxSandboxed())('CredentialServer tokens', () => {
  const socketIn = async (): Promise<string> => join(await tmp.make('ct'), 'c.sock');
  const BAD = { ok: false, reason: 'bad request' };
  const NONE = { ok: false, reason: 'none' } as const;

  test('answers a request that starts with the token', async () => {
    const [git, provider] = [await socketIn(), await socketIn()];
    const servers = [
      await CredentialServer.listen(git, async () => TOKEN),
      await CredentialServer.listenProviderKeys(provider, async () => NONE),
    ];
    try {
      expect(JSON.parse(await send(git, `${await readSocketToken(git)} get\n`))).toEqual(TOKEN);
      expect(JSON.parse(await send(provider, `${await readSocketToken(provider)} provider openrouter\n`))).toEqual(NONE);
    } finally {
      await Promise.all(servers.map((server) => server.close()));
    }
  });

  test('refuses a request without the token, with another one or with a short one', async () => {
    const [git, provider] = [await socketIn(), await socketIn()];
    let calls = 0;
    const servers = [
      await CredentialServer.listen(git, async () => { calls += 1; return TOKEN; }),
      await CredentialServer.listenProviderKeys(provider, async () => { calls += 1; return NONE; }),
    ];
    try {
      for (const [path, request] of [[git, 'get'], [provider, 'provider openrouter']] as const) {
        const short = (await readSocketToken(path))?.slice(1);
        for (const line of [request, `${newSocketToken()} ${request}`, `${short} ${request}`, ` ${request}`]) {
          expect(JSON.parse(await send(path, `${line}\n`))).toEqual(BAD);
        }
      }
      expect(calls).toBe(0);
    } finally {
      await Promise.all(servers.map((server) => server.close()));
    }
  });

  test('writes the token 0600 before the socket appears', async () => {
    const path = await socketIn();
    const rename = fsPromises.rename;
    const seen: Array<{ mode: number; socketThere: boolean }> = [];
    const spy = spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
      if (to === path) {
        const info = await stat(tokenPathFor(path));
        seen.push({ mode: info.mode & 0o777, socketThere: await stat(path).then(() => true, () => false) });
      }
      return rename(from, to);
    });
    try {
      const server = await CredentialServer.listen(path, async () => TOKEN);
      await server.close();
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual([{ mode: 0o600, socketThere: false }]);
  });

  test('a token that cannot be written leaves no socket and no staging file', async () => {
    const path = await socketIn();
    await mkdir(tokenPathFor(path));
    await expect(CredentialServer.listen(path, async () => TOKEN)).rejects.toThrow();
    expect(await fsPromises.readdir(join(path, '..'))).toEqual(['c.sock.token']);
  });

  test('a socket that cannot be published leaves no token', async () => {
    const path = await socketIn();
    await mkdir(path);
    await expect(CredentialServer.listen(path, async () => TOKEN)).rejects.toThrow();
    expect(await fsPromises.readdir(join(path, '..'))).toEqual(['c.sock']);
  });

  test('gives every server its own token', async () => {
    const [a, b] = [await socketIn(), await socketIn()];
    const servers = [await CredentialServer.listen(a, async () => TOKEN), await CredentialServer.listen(b, async () => TOKEN)];
    try {
      const first = await readFile(tokenPathFor(a), 'utf8');
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(await readFile(tokenPathFor(b), 'utf8')).not.toBe(first);
    } finally {
      await Promise.all(servers.map((server) => server.close()));
    }
  });

  test('removes its token when it closes', async () => {
    const path = await socketIn();
    const server = await CredentialServer.listen(path, async () => TOKEN);
    await server.close();
    await expect(stat(tokenPathFor(path))).rejects.toThrow();
    expect(await fsPromises.readdir(join(path, '..'))).toEqual([]);
  });

  test('a late close leaves a newer server\'s token', async () => {
    const path = await socketIn();
    const old = await CredentialServer.listen(path, async () => NONE);
    const fresh = await CredentialServer.listen(path, async () => TOKEN);
    try {
      const token = await readFile(tokenPathFor(path), 'utf8');
      await old.close();
      expect(await readFile(tokenPathFor(path), 'utf8')).toBe(token);
      expect(JSON.parse(await ask(path, 'get\n'))).toEqual(TOKEN);
    } finally {
      await fresh.close();
    }
  });
});

// The nax sandbox withholds real sockets or process inspection.
describe.skipIf(isNaxSandboxed())('CredentialServer started twice on one path', () => {
  const socketIn = async (): Promise<string> => join(await tmp.make('c2'), 'c.sock');
  const replyAs = (username: string) => async (): Promise<CredentialReply> => ({ ...TOKEN, username });

  /** Runs `body` with `onPublish` standing before every rename onto the socket's public path. */
  async function publishing(path: string, onPublish: (nth: number, rename: () => Promise<void>) => Promise<void>, body: () => Promise<void>): Promise<void> {
    const rename = fsPromises.rename;
    let published = 0;
    const spy = spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
      if (to !== path) return rename(from, to);
      published += 1;
      return onPublish(published, () => rename(from, to));
    });
    try {
      await body();
    } finally {
      spy.mockRestore();
    }
  }

  test('the live socket answers the token in the file, also after the other server closes', async () => {
    const path = await socketIn();
    let overtaken!: () => void;
    const second = new Promise<void>((resolve) => { overtaken = resolve; });
    // The first socket rename is held for the second server to write its token and publish, for as long as that takes
    // or until it is clear that it is waiting its turn.
    const hold = async (nth: number, rename: () => Promise<void>): Promise<void> => {
      if (nth === 1) await Promise.race([second, Bun.sleep(200)]);
      await rename();
      if (nth === 2) overtaken();
    };
    await publishing(path, hold, async () => {
      const servers = await Promise.all(['a', 'b'].map((name) => CredentialServer.listen(path, replyAs(name))));
      try {
        const live = JSON.parse(await ask(path, 'get\n')) as CredentialReply;
        expect(live).toMatchObject({ ok: true });
        const winner = live.ok ? ['a', 'b'].indexOf(live.username) : -1;
        await servers[1 - winner]?.close();
        expect(JSON.parse(await ask(path, 'get\n'))).toEqual(live);
      } finally {
        await Promise.all(servers.map((server) => server.close()));
      }
    });
  });

  test('a close that is removing its file does not take the file of a server starting on the same path', async () => {
    const path = await socketIn();
    const old = await CredentialServer.listen(path, replyAs('old'));
    let fresh: Promise<CredentialServer> | undefined;
    const rm = fsPromises.rm;
    // The first removal of the public socket waits for a new server to publish there, or until it is clear that the
    // new server is waiting its turn.
    const spy = spyOn(fsPromises, 'rm').mockImplementation(async (target, options) => {
      if (target === path && fresh === undefined) {
        fresh = CredentialServer.listen(path, replyAs('new'));
        await Promise.race([fresh, Bun.sleep(200)]);
      }
      return rm(target, options);
    });
    try {
      await old.close();
      await fresh;
      expect(JSON.parse(await ask(path, 'get\n'))).toMatchObject({ ok: true, username: 'new' });
    } finally {
      spy.mockRestore();
      await (await fresh)?.close();
    }
  });

  test('a first start that fails does not affect the second', async () => {
    const path = await socketIn();
    const failFirst = async (nth: number, rename: () => Promise<void>): Promise<void> => {
      if (nth === 1) throw new Error('rename refused');
      await rename();
    };
    await publishing(path, failFirst, async () => {
      const settled = await Promise.allSettled(['a', 'b'].map((name) => CredentialServer.listen(path, replyAs(name))));
      const started = settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
      try {
        expect(started).toHaveLength(1);
        expect(JSON.parse(await ask(path, 'get\n'))).toMatchObject({ ok: true });
      } finally {
        await Promise.all(started.map((server) => server.close()));
      }
    });
  });
});

// apps/runner/src/credentials/provider-cred.spec.ts
import { afterAll, describe, expect, test } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import {
  MAX_PROVIDER_REPLY_BYTES, PROVIDER_CRED_SOCKET_ENV, PROVIDER_CRED_TIMEOUT_MS, parseProviderReply, parseProviderRequest, replyTooLarge,
  parseSecretReply, requestProviderKey, runProviderCred, type ProviderCredIo, type ProviderCredReply, type SecretCredReply,
} from './provider-cred';
import { CredentialServer } from './cred-server';
import { tokenPathFor } from './socket-token';
import { isNaxSandboxed } from '../../test/helpers/test-environment';
import { makeTempDirs } from '../../test/helpers/tmp';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

const API_KEY: ProviderCredReply = { ok: true, key: 'k1', expiresAt: 1, account: 'koda:global:fleet' };
const ASK = { version: 1, providerId: 'openrouter' };

/** The helper's whole outside world: stdin, stdout, stderr, the environment and the one socket call. */
function io(
  body: unknown,
  reply: ProviderCredReply | (() => Promise<ProviderCredReply>),
  env: Readonly<Record<string, string | undefined>> = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: Array<{ path: string; providerId: string }> = [];
  const seam: ProviderCredIo & { out: string[]; err: string[]; asked: Array<{ path: string; providerId: string }> } = {
    out, err, asked,
    readStdin: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    write: (text) => { out.push(text); },
    warn: (line) => { err.push(line); },
    env,
    request: async (path, providerId) => {
      asked.push({ path, providerId });
      return typeof reply === 'function' ? await reply() : reply;
    },
    requestSecret: async () => ({ ok: false, reason: 'unavailable' }),
  };
  return seam;
}

describe('runProviderCred (US-009)', () => {
  test('AC-1: get writes the api-key reply for the provider in the nax request and exits 0', async () => {
    const x = io(ASK, API_KEY, { [PROVIDER_CRED_SOCKET_ENV]: '/run/jobs/j1/provider-keys.sock' });
    expect(await runProviderCred(['get'], x)).toBe(0);
    expect(x.out.join('')).toBe('{"version":1,"kind":"api-key","key":"k1","expiresAt":1,"account":"koda:global:fleet"}\n');
    expect(x.asked).toEqual([{ path: '/run/jobs/j1/provider-keys.sock', providerId: 'openrouter' }]);
    expect(x.err).toEqual([]);
  });

  test('AC-2: --socket wins over the inherited KODA_PROVIDER_CRED_SOCKET', async () => {
    const x = io(ASK, API_KEY, { [PROVIDER_CRED_SOCKET_ENV]: '/run/jobs/other/provider-keys.sock' });
    expect(await runProviderCred(['--socket', '/run/jobs/this/provider-keys.sock', 'get'], x)).toBe(0);
    expect(x.asked).toEqual([{ path: '/run/jobs/this/provider-keys.sock', providerId: 'openrouter' }]);
  });

  test('AC-3: with neither --socket nor the environment the helper declines and exits 0', async () => {
    const x = io(ASK, API_KEY);
    expect(await runProviderCred(['get'], x)).toBe(0);
    expect(x.out.join('')).toBe('{"version":1,"decline":true}\n');
    expect(x.asked).toEqual([]);
    expect(x.err).toEqual([]);
  });

  test('AC-4: a `none` answer declines, so nax falls back to the machine credentials file', async () => {
    const x = io(ASK, { ok: false, reason: 'none' }, { [PROVIDER_CRED_SOCKET_ENV]: '/s/p.sock' });
    expect(await runProviderCred(['get'], x)).toBe(0);
    expect(x.out.join('')).toBe('{"version":1,"decline":true}\n');
    expect(x.err).toEqual([]);
  });

  for (const reason of ['revoked', 'error', 'bad request'] as const) {
    test(`AC-5: a ${reason} answer exits 1 with one non-secret stderr line and no stdout`, async () => {
      const x = io(ASK, { ok: false, reason }, { [PROVIDER_CRED_SOCKET_ENV]: '/s/p.sock' });
      expect(await runProviderCred(['get'], x)).toBe(1);
      expect(x.out).toEqual([]);
      expect(x.err).toHaveLength(1);
      expect(x.err[0]).not.toContain('\n');
      expect(x.err[0]).not.toContain('sk-');
      expect(x.err[0]?.length ?? 0).toBeGreaterThan(0);
    });
  }

  test('AC-6: a socket error exits 1 with one non-secret stderr line and never a decline', async () => {
    const x = io(ASK, () => Promise.reject(new Error('connect ECONNREFUSED /s/p.sock')), { [PROVIDER_CRED_SOCKET_ENV]: '/s/p.sock' });
    expect(await runProviderCred(['get'], x)).toBe(1);
    expect(x.out).toEqual([]);   // no decline: a job that lost its socket must fail loudly, not switch to a local key
    expect(x.err).toHaveLength(1);
    expect(x.err[0]).not.toContain('ECONNREFUSED');
  });

  test('AC-6: a path nothing listens on exits 1, writes no stdout and no decline', async () => {
    const path = join(await tmp.make('pc'), 'nothing.sock');
    const out: string[] = [];
    const err: string[] = [];
    const x: ProviderCredIo = {
      readStdin: async () => JSON.stringify(ASK),
      write: (text) => { out.push(text); },
      warn: (line) => { err.push(line); },
      env: { [PROVIDER_CRED_SOCKET_ENV]: path },
      request: (sock, providerId) => requestProviderKey(sock, providerId),
      requestSecret: async () => ({ ok: false, reason: 'unavailable' }),
    };
    expect(await runProviderCred(['get'], x)).toBe(1);
    expect(out).toEqual([]);
    expect(err).toHaveLength(1);
  });

  test('a request that is not one of nax\'s is refused, never sent to the socket', async () => {
    for (const body of ['', 'not json', JSON.stringify({ version: 2, providerId: 'openrouter' }), JSON.stringify({ version: 1, providerId: 'Bad Id' })]) {
      const x = io(body, API_KEY, { [PROVIDER_CRED_SOCKET_ENV]: '/s/p.sock' });
      expect(await runProviderCred(['get'], x)).toBe(1);
      expect(x.out).toEqual([]);
      expect(x.err).toHaveLength(1);
      expect(x.asked).toEqual([]);
    }
  });

  test('an unknown action fails rather than declining', async () => {
    const x = io(ASK, API_KEY, { [PROVIDER_CRED_SOCKET_ENV]: '/s/p.sock' });
    expect(await runProviderCred([], x)).toBe(1);
    expect(x.out).toEqual([]);
    expect(x.asked).toEqual([]);
  });

  test('a --socket without its path fails rather than declining', async () => {
    const x = io(ASK, API_KEY, { [PROVIDER_CRED_SOCKET_ENV]: '/s/p.sock' });
    expect(await runProviderCred(['--socket'], x)).toBe(1);
    expect(x.out).toEqual([]);
    expect(x.asked).toEqual([]);
    expect(x.err).toHaveLength(1);
  });

  test('a key or account beyond nax\'s schema limits is refused, not written', async () => {
    for (const reply of [{ ...API_KEY, key: 'k'.repeat(8193) }, { ...API_KEY, account: 'a'.repeat(201) }, { ...API_KEY, expiresAt: Number.NaN }] as ProviderCredReply[]) {
      const x = io(ASK, reply, { [PROVIDER_CRED_SOCKET_ENV]: '/s/p.sock' });
      expect(await runProviderCred(['get'], x)).toBe(1);
      expect(x.out).toEqual([]);
      expect(x.err).toHaveLength(1);
    }
  });

  test('the reply never carries the key anywhere but the key field', async () => {
    const x = io(ASK, { ...API_KEY, key: 'sk-or-secret' }, { [PROVIDER_CRED_SOCKET_ENV]: '/s/p.sock' });
    await runProviderCred(['get'], x);
    expect(x.err).toEqual([]);
    expect(JSON.parse(x.out.join(''))).toEqual({ version: 1, kind: 'api-key', key: 'sk-or-secret', expiresAt: 1, account: 'koda:global:fleet' });
  });
});

describe('koda-runner provider-cred through the real binary (US-009)', () => {
  const MAIN = join(import.meta.dir, '..', 'main.ts');
  async function cli(argv: string[], stdin: string, env: Record<string, string> = {}) {
    const proc = Bun.spawn([process.execPath, MAIN, ...argv], {
      stdin: new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, KODA_PROVIDER_CRED_SOCKET: '', ...env },
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, code };
  }

  test('dispatchInternal recognizes provider-cred before commander, and with no socket it declines', async () => {
    const out = await cli(['provider-cred', 'get'], '{"version":1,"providerId":"openrouter"}');
    expect(out.code).toBe(0);
    expect(out.stdout).toBe('{"version":1,"decline":true}\n');
    expect(out.stderr).toBe('');
  });

  test('a socket nothing listens on exits 1 through the real binary and prints no decline', async () => {
    const path = join(await tmp.make('pc-cli'), 'gone.sock');
    const out = await cli(['provider-cred', 'get'], '{"version":1,"providerId":"openrouter"}', { KODA_PROVIDER_CRED_SOCKET: path });
    expect(out.code).toBe(1);
    expect(out.stdout).toBe('');
    expect(out.stderr.trim().split('\n')).toHaveLength(1);
  });
});

// The nax sandbox withholds real Unix socket binding.
describe.skipIf(isNaxSandboxed())('provider-cred and the socket token', () => {
  const MAIN = join(import.meta.dir, '..', 'main.ts');
  const TOKEN = 'ab'.repeat(32);
  const run = async (argv: string[], env: Record<string, string> = {}) => {
    const proc = Bun.spawn([process.execPath, MAIN, ...argv], {
      stdin: new TextEncoder().encode(JSON.stringify(ASK)), stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, KODA_PROVIDER_CRED_SOCKET: '', ...env },
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, code };
  };

  test.each(['--socket', 'the environment'])('`get` sends the token from the file, with the socket named by %s', async (how) => {
    const path = join(await tmp.make('pct'), 'p.sock');
    const lines: string[] = [];
    const server = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        lines.push(chunk);
        socket.end('{"ok":false,"reason":"none"}\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      await writeFile(tokenPathFor(path), TOKEN);
      const out = how === '--socket'
        ? await run(['provider-cred', '--socket', path, 'get'])
        : await run(['provider-cred', 'get'], { KODA_PROVIDER_CRED_SOCKET: path });
      expect(out).toEqual({ code: 0, stdout: '{"version":1,"decline":true}\n', stderr: '' });
      expect(lines).toEqual([`${TOKEN} provider openrouter\n`]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('without the token file it exits 1 with the unreachable line, naming neither the token nor its file', async () => {
    const path = join(await tmp.make('pct'), 'p.sock');
    let calls = 0;
    const server = await CredentialServer.listenProviderKeys(path, async () => { calls += 1; return { ok: false, reason: 'none' }; });
    try {
      await rm(tokenPathFor(path));
      const out = await run(['provider-cred', '--socket', path, 'get']);
      expect(out).toEqual({ code: 1, stdout: '', stderr: 'koda provider key unavailable: the job\'s provider-key socket is not reachable\n' });
      expect(calls).toBe(0);
    } finally {
      await server.close();
    }
  });
});

describe('the socket reply bound (US-009)', () => {
  const KEY_CHARS = 8_192;   // nax's helper schema: `key` <= 8192 characters
  const ACCOUNT_CHARS = 200;
  /** The largest reply nax's schema allows, JSON-serialized: the shape the client has to accept. */
  const reply = (key: string): string => JSON.stringify({ ok: true, key, expiresAt: 1, account: 'a'.repeat(ACCOUNT_CHARS) });
  const KEYS = [
    ['plain', 'k'.repeat(KEY_CHARS)],
    ['backslash-escaped', '\\'.repeat(KEY_CHARS)],            // 2 bytes each once serialized: 16 384
    ['control-escaped', '\u0000'.repeat(KEY_CHARS)],          // 6 bytes each once serialized: 49 152
    ['multibyte', '漢'.repeat(KEY_CHARS)],                     // 3 bytes each in UTF-8: 24 576
    ['astral', '😀'.repeat(KEY_CHARS / 2)],                    // a surrogate pair each: 16 384
  ] as const;

  test('a schema-valid reply fits the bound however its key serializes', () => {
    for (const [label, key] of KEYS) {
      expect(replyTooLarge(reply(key)), `an ${label} key at nax's 8192-character limit must not be "reply too large"`).toBe(false);
    }
  });

  test('the buffer stays bounded', () => {
    expect(replyTooLarge('x'.repeat(MAX_PROVIDER_REPLY_BYTES)), 'a reply exactly at the bound still fits').toBe(false);
    expect(replyTooLarge('x'.repeat(MAX_PROVIDER_REPLY_BYTES + 1)), 'one byte over the bound does not').toBe(true);
  });
});

describe('parseProviderRequest', () => {
  test('reads nax\'s version 1 request', () => {
    expect(parseProviderRequest('{"version":1,"providerId":"openrouter"}')).toEqual({ ok: true, providerId: 'openrouter' });
    expect(parseProviderRequest('{"version":1,"providerId":"openrouter"}\n')).toEqual({ ok: true, providerId: 'openrouter' });
  });
  test('refuses anything else', () => {
    for (const text of ['', '{}', '{"version":1}', '{"version":1,"providerId":""}', '{"version":1,"providerId":"Bad Id"}', '{"version":"1","providerId":"openrouter"}', 'nope']) {
      expect(parseProviderRequest(text).ok).toBe(false);
    }
  });
});

describe('requestProviderKey', () => {
  test('a missing socket is `unavailable`, never a throw', async () => {
    expect(await requestProviderKey(join(await tmp.make('pc'), 'gone.sock'), 'openrouter')).toEqual({ ok: false, reason: 'unavailable' });
  });
  test('the helper timeout is under nax\'s 60 s helper timeout', () => {
    expect(PROVIDER_CRED_TIMEOUT_MS).toBeLessThan(60_000);
  });
});

describe('parseProviderReply', () => {
  test('reads the two reply shapes', () => {
    expect(parseProviderReply('{"ok":true,"key":"k1","expiresAt":2,"account":"a"}\n')).toEqual({ ok: true, key: 'k1', expiresAt: 2, account: 'a' });
    expect(parseProviderReply('{"ok":false,"reason":"none"}')).toEqual({ ok: false, reason: 'none' });
    expect(parseProviderReply('{"ok":false,"reason":"revoked"}')).toEqual({ ok: false, reason: 'revoked' });
  });
  test('refuses anything that is not exactly one of those shapes', () => {
    for (const text of ['not json', '{"ok":true,"key":"k1"}', '{"ok":true,"key":"k1","expiresAt":"2","account":"a"}', '{"ok":false,"reason":"whatever"}', '{"ok":true,"key":1,"expiresAt":2,"account":"a"}']) {
      expect(parseProviderReply(text)).toEqual({ ok: false, reason: 'bad reply' });
    }
  });
});

describe('a named secret', () => {
  const WANT = { version: 1, secret: 'API_KEY' };
  const SOCKET = { [PROVIDER_CRED_SOCKET_ENV]: '/s/p.sock' };

  function secretIo(body: unknown, reply: SecretCredReply | (() => Promise<SecretCredReply>), env = SOCKET as Record<string, string>) {
    const x = io(body, API_KEY, env);
    const secrets: Array<{ path: string; name: string }> = [];
    const requestSecret: ProviderCredIo['requestSecret'] = async (path, name) => {
      secrets.push({ path, name });
      return typeof reply === 'function' ? await reply() : reply;
    };
    return { ...x, requestSecret, secrets };
  }

  test('is written as an api-key reply with no expiry', async () => {
    const x = secretIo(WANT, { ok: true, value: 'sentinel' });
    expect(await runProviderCred(['get'], x)).toBe(0);
    expect(x.out.join('')).toBe('{"version":1,"kind":"api-key","key":"sentinel"}\n');
    expect(x.secrets).toEqual([{ path: '/s/p.sock', name: 'API_KEY' }]);
    expect(x.asked).toEqual([]);
    expect(x.err).toEqual([]);
  });

  test.each([['no socket', {}], ['a `none` answer', SOCKET]])('declines on %s', async (_label, env) => {
    const x = secretIo(WANT, { ok: false, reason: 'none' }, env as Record<string, string>);
    expect(await runProviderCred(['get'], x)).toBe(0);
    expect(x.out.join('')).toBe('{"version":1,"decline":true}\n');
    expect(x.err).toEqual([]);
  });

  const failures: Array<[string, SecretCredReply | (() => Promise<SecretCredReply>)]> = [
    ...(['error', 'bad request', 'unavailable', 'timeout', 'reply too large', 'bad reply'] as const)
      .map((reason): [string, SecretCredReply] => [reason, { ok: false, reason }]),
    ['a client that throws', async () => { throw new Error('API_KEY sentinel'); }],
    ['a value beyond nax\'s schema limit', { ok: true, value: 'sentinel'.repeat(1025) }],
  ];
  test.each(failures)('%s exits 1 with one fixed line naming neither the secret nor its value', async (_label, reply) => {
    const x = secretIo(WANT, reply);
    expect(await runProviderCred(['get'], x)).toBe(1);
    expect(x.out).toEqual([]);
    expect(x.err).toHaveLength(1);
    expect(x.err[0]).toStartWith('koda secret unavailable: ');
    expect(x.err[0]).not.toMatch(/API_KEY|sentinel|provider key|\n/);
  });

  test.each([
    ['both secret and providerId', { version: 1, secret: 'API_KEY', providerId: 'openrouter' }],
    ['neither', { version: 1 }],
    ['a bad name', { version: 1, secret: 'API-KEY' }],
    ['a name of 129 characters', { version: 1, secret: 'a'.repeat(129) }],
    ['another version', { version: 2, secret: 'API_KEY' }],
  ])('a request with %s is refused and never sent', async (_label, body) => {
    const x = secretIo(body, { ok: true, value: 'sentinel' });
    expect(await runProviderCred(['get'], x)).toBe(1);
    expect(x.out).toEqual([]);
    expect(x.err).toHaveLength(1);
    expect(x.secrets).toEqual([]);
    expect(x.asked).toEqual([]);
  });

  test('parseSecretReply reads the two reply shapes and nothing else', () => {
    expect(parseSecretReply('{"ok":true,"value":"v"}\n')).toEqual({ ok: true, value: 'v' });
    for (const reason of ['none', 'error', 'bad request'] as const) {
      expect(parseSecretReply(JSON.stringify({ ok: false, reason }))).toEqual({ ok: false, reason });
    }
    for (const text of ['nope', '{"ok":true}', '{"ok":true,"value":1}', '{"ok":true,"value":""}', '{"ok":false,"reason":"revoked"}']) {
      expect(parseSecretReply(text)).toEqual({ ok: false, reason: 'bad reply' });
    }
  });
});

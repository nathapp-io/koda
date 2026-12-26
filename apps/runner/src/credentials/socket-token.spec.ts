// apps/runner/src/credentials/socket-token.spec.ts
import { afterAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeTempDirs } from '../../test/helpers/tmp';
import { newSocketToken, readSocketToken, tokenMatches, tokenPathFor } from './socket-token';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

const TOKEN = 'ab'.repeat(32);
const socketIn = async (): Promise<string> => join(await tmp.make('st'), 'c.sock');

describe('socket tokens', () => {
  test('the token file lies beside the socket', () => {
    expect(tokenPathFor('/s/a.sock')).toBe('/s/a.sock.token');
  });

  test('a new token is 64 hex characters and differs each time', () => {
    const first = newSocketToken();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(newSocketToken()).not.toBe(first);
  });

  test('reads the token from the file', async () => {
    const path = await socketIn();
    await writeFile(tokenPathFor(path), TOKEN, { mode: 0o600 });
    expect(await readSocketToken(path)).toBe(TOKEN);
  });

  test('an absent file is null', async () => {
    expect(await readSocketToken(await socketIn())).toBeNull();
  });

  test.each([
    ['empty', ''], ['short', TOKEN.slice(1)], ['long', `${TOKEN}a`], ['not hex', 'g'.repeat(64)], ['followed by a newline', `${TOKEN}\n`],
  ])('a file that is %s is null', async (_name, content) => {
    const path = await socketIn();
    await writeFile(tokenPathFor(path), content);
    expect(await readSocketToken(path)).toBeNull();
  });

  test('a link is null, even to a good token', async () => {
    const path = await socketIn();
    await writeFile(`${path}.real`, TOKEN);
    await symlink(`${path}.real`, tokenPathFor(path));
    expect(await readSocketToken(path)).toBeNull();
  });

  test('a directory is null', async () => {
    const path = await socketIn();
    await mkdir(tokenPathFor(path));
    expect(await readSocketToken(path)).toBeNull();
  });

  test('a named pipe is null and does not block', async () => {
    const path = await socketIn();
    expect(await Bun.spawn(['mkfifo', tokenPathFor(path)]).exited).toBe(0);
    expect(await readSocketToken(path)).toBeNull();
  });

  test.skipIf(process.getuid?.() === 0)('a file without read permission is null', async () => {
    const path = await socketIn();
    await writeFile(tokenPathFor(path), TOKEN);
    await chmod(tokenPathFor(path), 0o000);
    expect(await readSocketToken(path)).toBeNull();
  });

  test('only the same token matches', () => {
    expect(tokenMatches(TOKEN, TOKEN)).toBe(true);
    for (const given of ['', TOKEN.slice(1), `${TOKEN}a`, 'cd'.repeat(32), 'ß'.repeat(32)]) {
      expect(tokenMatches(TOKEN, given)).toBe(false);
    }
  });
});

// apps/runner/src/credentials/socket-token.ts
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

/** The file that holds a credential socket's token. */
export const tokenPathFor = (socketPath: string): string => `${socketPath}.token`;

export function newSocketToken(): string {
  return randomBytes(TOKEN_BYTES).toString('hex');
}

/** A private name in the socket's own directory, no longer than a socket's name, to rename into place from. */
export const stagingPathFor = (socketPath: string): string => join(dirname(socketPath), `.${randomBytes(3).toString('hex')}`);

/**
 * The token beside `socketPath`, or null when the file is absent, unreadable or does not hold 64 hex characters.
 * A link is not followed, and anything but a regular file (a pipe would block) counts as unreadable.
 */
export async function readSocketToken(socketPath: string): Promise<string | null> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(tokenPathFor(socketPath), flags).catch(() => null);
  if (handle === null) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== TOKEN_BYTES * 2) return null;
    const text = await handle.readFile('utf8');
    return TOKEN_PATTERN.test(text) ? text : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/** Constant time for any `given` of the right length; only the length, which is no secret, ends it early. */
export function tokenMatches(expected: string, given: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(given, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Puts `token` beside `socketPath`, mode 0600, whole or not at all. Returns the file's inode. */
export async function writeSocketToken(socketPath: string, token: string): Promise<number> {
  const staging = stagingPathFor(socketPath);
  try {
    await writeFile(staging, token, { mode: 0o600, flag: 'wx' });
    await chmod(staging, 0o600);
    const { ino } = await lstat(staging);
    await rename(staging, tokenPathFor(socketPath));
    return ino;
  } catch (error) {
    await rm(staging, { force: true });
    throw error;
  }
}

/**
 * Removes the token file only while it is still the one this server wrote. The content is compared as well as the
 * inode: a filesystem may give a replaced file's inode to a later one.
 */
export async function removeSocketToken(socketPath: string, token: string, inode: number): Promise<void> {
  const path = tokenPathFor(socketPath);
  const current = await lstat(path).catch(() => null);
  if (current?.ino === inode && (await readSocketToken(socketPath)) === token) await rm(path, { force: true });
}

export interface TokenOutcomes<T> {
  readonly unavailable: T;
  readonly timeout: T;
  /** True for the answer a server gives to a token that is not its own. */
  readonly refused: (reply: T) => boolean;
}

/**
 * One request under the socket's token, all within `timeoutMs`, reading the token included. A server that replaced the
 * one whose token was read refuses it, so a refused request reads the token again and is sent once more. `exchange`
 * closes its connection when `signal` aborts.
 */
export async function requestWithToken<T>(
  socketPath: string,
  timeoutMs: number,
  exchange: (token: string, signal: AbortSignal) => Promise<T>,
  outcomes: TokenOutcomes<T>,
): Promise<T> {
  const deadline = new AbortController();
  const expired = new Promise<T>((resolve) => {
    deadline.signal.addEventListener('abort', () => resolve(outcomes.timeout), { once: true });
  });
  const attempt = async (): Promise<T> => {
    const token = await readSocketToken(socketPath);
    if (deadline.signal.aborted) return outcomes.timeout;
    return token === null ? outcomes.unavailable : exchange(token, deadline.signal);
  };
  const atMostTwice = async (): Promise<T> => {
    const reply = await attempt();
    return outcomes.refused(reply) ? attempt() : reply;
  };
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    return await Promise.race([expired, atMostTwice()]);
  } finally {
    clearTimeout(timer);
  }
}

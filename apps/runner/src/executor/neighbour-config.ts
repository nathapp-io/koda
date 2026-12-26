import { readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { RunnerFolders } from '../config/runner-config';

/**
 * A runner home beside this one may keep its sockets and its nax home elsewhere. What no sandboxed command may read
 * there: the socket folder, and the credential files and profiles of the nax home.
 */

const absolute = (value: unknown): string | null => (typeof value === 'string' && isAbsolute(value) ? value : null);

async function read(path: string, warn: (message: string) => void): Promise<Readonly<Record<string, unknown>> | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (typeof value === 'object' && value !== null) return value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  }
  warn(`folders it names stay readable to sandboxed commands, it cannot be read: ${path}`);
  return null;
}

async function naxHomePaths(naxHome: string): Promise<string[]> {
  const names = await readdir(naxHome).catch(() => [] as string[]);
  return [...names.filter((name) => name.startsWith('credentials')), 'profiles'].map((name) => join(naxHome, name));
}

/** What it points at, or its defaults where its `runner.json` names nothing. The paths may not exist. */
export async function neighbourPaths(home: string, defaults: RunnerFolders, warn: (message: string) => void): Promise<readonly string[]> {
  const config = await read(join(home, 'runner.json'), warn);
  const socketDir = absolute(config?.['socketDir']) ?? defaults.socketDir;
  const naxHome = absolute(config?.['naxHome']) ?? defaults.naxHome;
  return [socketDir, ...(await naxHomePaths(naxHome))];
}

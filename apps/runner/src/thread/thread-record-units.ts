import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WebExposureRestore } from '@nathapp/nax-agent/web';
import { META_FILE, TRANSCRIPT_DIR } from './thread-paths';
import { sameContent, statOrNull, type RecordFs } from './thread-record-fs';
import { WEB_EXPOSURE_FILE, parseSnapshot } from './web/exposure-snapshot';

/**
 * A record is its transcript and `thread.json` together. Two records of one thread come from running an older runner
 * again after a move: the one written to last is the thread's, and the other is set aside whole.
 */
export const UNIT_NAMES: readonly string[] = [TRANSCRIPT_DIR, META_FILE];

/** True when both places hold one of the unit's names with different content. */
export async function inConflict(left: string, right: string): Promise<boolean> {
  for (const name of UNIT_NAMES) {
    const both = (await statOrNull(join(left, name))) !== null && (await statOrNull(join(right, name))) !== null;
    if (both && !(await sameContent(join(left, name), join(right, name)))) return true;
  }
  return false;
}

async function newest(path: string): Promise<number> {
  const info = await statOrNull(path);
  if (info === null) return 0;
  if (!info.isDirectory()) return info.mtimeMs;
  const times = await Promise.all((await readdir(path)).map((name) => newest(join(path, name))));
  return Math.max(0, ...times);
}

/** When a unit in `dir` was last written. */
export async function lastWritten(dir: string): Promise<number> {
  return Math.max(...(await Promise.all(UNIT_NAMES.map((name) => newest(join(dir, name))))));
}

const exposurePath = (dir: string): string => join(dir, TRANSCRIPT_DIR, WEB_EXPOSURE_FILE);

/** The stored exposure of a unit: undefined with no file, null for a file that cannot be trusted. */
async function exposureOf(dir: string): Promise<WebExposureRestore | null | undefined> {
  try {
    return parseSnapshot(await readFile(exposurePath(dir), 'utf8')) ?? null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
  }
}

const isExposed = (exposure: WebExposureRestore | null | undefined): boolean =>
  exposure !== undefined && (exposure === null || exposure.exposedAt !== null);

/**
 * Marks the unit in `keep` exposed when the one in `drop` is and it is not. It keeps its own links, and the mark
 * carries no grant: nothing a person vouched for in the other record counts here. Done before anything is moved.
 */
export async function carryExposure(fs: RecordFs, keep: string, drop: string): Promise<void> {
  const [kept, dropped] = await Promise.all([exposureOf(keep), exposureOf(drop)]);
  if (!isExposed(dropped) || isExposed(kept)) return;
  const snapshot = {
    exposedAt: dropped?.exposedAt ?? new Date().toISOString(),
    seenUrls: kept?.seenUrls ?? [],
    searches: Math.max(kept?.searches ?? 0, dropped?.searches ?? 0),
  };
  const folder = join(keep, TRANSCRIPT_DIR);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const temp = join(folder, `.${WEB_EXPOSURE_FILE}.tmp`);
  await writeFile(temp, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
  await fs.sync(temp);
  await rename(temp, exposurePath(keep));
  await fs.sync(folder);
}

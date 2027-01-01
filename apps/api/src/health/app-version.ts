import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const APP_VERSION = Symbol('APP_VERSION');

/** Reads the process working directory's package version once when the health module is initialized. */
export function readAppVersion(cwd: string = process.cwd()): string | null {
  try {
    const packageJson = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as unknown;
    if (typeof packageJson !== 'object' || packageJson === null || !('version' in packageJson)) return null;
    const version = packageJson.version;
    return typeof version === 'string' && version.trim().length > 0 ? version : null;
  } catch {
    return null;
  }
}

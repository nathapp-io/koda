import { lstat, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { RULES_NOT_APPLIED } from '../capabilities/job-rules-check';
import { RESERVED_PREFIX } from './nax-process';

export const RESERVED_PROFILE_REASON = 'reserved nax profile name in the repository';

const isLink = async (path: string): Promise<boolean> => {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
};

/**
 * nax merges `<clone>/.nax/profiles/<name>.json` and `<name>.env` over the global profile of the same name. Why a job
 * cannot run in this clone, or null: then `.nax/profiles` exists, and a sandboxed command cannot write into it.
 */
export async function repoProfilesRefusal(repoDir: string): Promise<string | null> {
  const nax = join(repoDir, '.nax');
  const profiles = join(nax, 'profiles');
  try {
    if ((await isLink(nax)) || (await isLink(profiles))) return RESERVED_PROFILE_REASON;
    await mkdir(profiles, { recursive: true });
    const names = await readdir(profiles);
    return names.some((name) => name.toLowerCase().startsWith(RESERVED_PREFIX)) ? RESERVED_PROFILE_REASON : null;
  } catch {
    return RULES_NOT_APPLIED;   // no folder to hold shut
  }
}

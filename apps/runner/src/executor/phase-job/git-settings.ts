import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';

/** The clone's own git settings, as text; a file that is not there is null. */
export interface GitSettings {
  readonly gitConfig: string;
  readonly gitAttributes: string | null;
  readonly gitWorktreeConfig: string | null;
}

export const GIT_SETTINGS_CHANGED = 'git settings changed';

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

async function kindOf(path: string): Promise<'absent' | 'folder' | 'other'> {
  try {
    return (await lstat(path)).isDirectory() ? 'folder' : 'other';
  } catch (error) {
    if (missing(error)) return 'absent';
    throw error;
  }
}

/** The text of a regular file, or null when there is none. A link is refused, and nothing here follows one. */
export async function textOf(path: string): Promise<string | null> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  try {
    if (!(await file.stat()).isFile()) throw new Error('not a regular file');
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

/**
 * Reads without running git. Throws when a setting is not a plain file in a plain folder, or when `commondir` would
 * make git read its settings from another place.
 */
export async function readGitSettings(repoDir: string): Promise<GitSettings> {
  const gitDir = join(repoDir, '.git');
  const info = join(gitDir, 'info');
  if (await kindOf(gitDir) !== 'folder' || await kindOf(info) === 'other' || await kindOf(join(gitDir, 'commondir')) !== 'absent') {
    throw new Error('git folder not as cloned');
  }
  const gitConfig = await textOf(join(gitDir, 'config'));
  if (gitConfig === null) throw new Error('git config is gone');
  return { gitConfig, gitAttributes: await textOf(join(info, 'attributes')), gitWorktreeConfig: await textOf(join(gitDir, 'config.worktree')) };
}

/** True when each setting is the same regular file with the same text as before, or still absent. */
export async function gitSettingsUnchanged(repoDir: string, before: GitSettings): Promise<boolean> {
  try {
    const now = await readGitSettings(repoDir);
    return now.gitConfig === before.gitConfig && now.gitAttributes === before.gitAttributes && now.gitWorktreeConfig === before.gitWorktreeConfig;
  } catch {
    return false;
  }
}

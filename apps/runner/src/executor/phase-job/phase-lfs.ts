import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Git } from '../git';
import { chunks } from './protected-content';
import { NO_REPLACE } from './protected-paths';

export const LFS_NOT_SUPPORTED = 'git lfs changes are not supported';

export interface LfsInput {
  readonly git: Git;
  readonly mirrorDir: string;
  readonly startSha: string;
  readonly defaultSha: string;
  readonly gatedSha: string;
}

const fields = (text: string): string[] => text.split('\0').filter((field) => field !== '');
/** An index of this check's own; the next phase rewrites the mirror's. */
const INDEX = 'lfs-index';

/**
 * True when a commit this phase would push adds or changes a file that commit's attributes give `filter=lfs`: the
 * runner uploads no LFS objects. Read in the mirror, commit by commit, since a file removed again is pushed too. A
 * merge counts only what differs from each of its parents.
 */
export async function addsLfsFiles({ git, mirrorDir, startSha, defaultSha, gatedSha }: LfsInput): Promise<boolean> {
  const index = join(mirrorDir, INDEX);
  const options = { cwd: mirrorDir, env: { ...NO_REPLACE, GIT_DIR: mirrorDir, GIT_INDEX_FILE: index } };
  const read = async (args: readonly string[]): Promise<string> => git.ok(args, options);
  const commits = (await read(['rev-list', gatedSha, `^${startSha}`, `^${defaultSha}`])).split('\n').filter((line) => line !== '');
  try {
    for (const commit of commits) {
      const changed = fields(await read(['diff-tree', '-r', '-c', '--root', '--no-renames', '--no-commit-id', '--name-only', '-z', commit]));
      for (const chunk of chunks(changed)) {
        // Those the commit still holds: a removed file adds nothing.
        const held = fields(await read(['ls-tree', '-z', '--name-only', '--full-tree', commit, '--', ...chunk.map((path) => `:(literal)${path}`)]));
        if (held.length === 0) continue;
        await read(['read-tree', commit]);
        // `-z` answers triples: path, attribute, value.
        const answered = fields(await read(['check-attr', '--cached', '-z', 'filter', '--', ...held]));
        if (answered.some((value, at) => at % 3 === 2 && value === 'lfs')) return true;
      }
    }
    return false;
  } finally {
    await rm(index, { force: true });
  }
}

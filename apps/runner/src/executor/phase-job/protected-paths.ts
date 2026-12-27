import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PHASE_RESULT_LIMITS } from '@nathapp/fleet-protocol';
import { GitError, type Git } from '../git';

export interface ProtectedPathsInput {
  readonly git: Git;
  readonly repoDir: string;
  readonly startSha: string;
  readonly defaultSha: string;
  readonly patterns: readonly string[];
}

/** A replace ref the agent wrote must not decide what the start or the default branch held. */
const NO_REPLACE = { GIT_NO_REPLACE_OBJECTS: '1' } as const;

/**
 * Missions design §6: the protected paths whose content is neither that of the phase's start nor that of the default
 * branch. What is judged is what committing everything would hold, staged in an index of its own.
 */
export async function protectedPathViolations(input: ProtectedPathsInput): Promise<string[]> {
  const { git, repoDir, startSha, defaultSha, patterns } = input;
  if (patterns.length === 0) return [];   // no pathspec would mean every path
  const scratch = await mkdtemp(join(tmpdir(), 'koda-protected-'));
  try {
    const options = { cwd: repoDir, env: { ...NO_REPLACE, GIT_INDEX_FILE: join(scratch, 'index') } };
    await git.ok(['read-tree', 'HEAD'], options);
    await git.ok(['add', '-A'], options);
    const specs = patterns.map((pattern) => `:(glob)${pattern}`);
    const changedSince = async (sha: string): Promise<string[]> =>
      (await git.ok(['diff', '--cached', '--name-only', '--no-renames', '-z', sha, '--', ...specs], options)).split('\0').filter((path) => path !== '');
    const sinceDefault = new Set(await changedSince(defaultSha));
    return (await changedSince(startSha)).filter((path) => sinceDefault.has(path)).sort();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** What HEAD changed in `paths` since the start, cut to what a phase result may hold. */
export async function protectedDiff(input: { git: Git; repoDir: string; startSha: string; paths: readonly string[] }): Promise<string> {
  const { git, repoDir, startSha, paths } = input;
  const limit = PHASE_RESULT_LIMITS.maxDiffBytes;
  const specs = paths.slice(0, PHASE_RESULT_LIMITS.maxViolations).map((path) => `:(literal)${path}`);
  const args = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', startSha, 'HEAD', '--', ...specs];
  const chunks: Uint8Array[] = [];
  let length = 0;
  const result = await git.run(args, {
    cwd: repoDir,
    env: NO_REPLACE,
    onStdout: (chunk) => {
      chunks.push(chunk.slice(0, limit - length));
      length += chunks.at(-1)?.byteLength ?? 0;
      return length < limit;
    },
  });
  if (result.code !== 0) throw new GitError(args, result);
  // `stream` holds back a character the cut split.
  return new TextDecoder().decode(Buffer.concat(chunks, length), { stream: length >= limit });
}

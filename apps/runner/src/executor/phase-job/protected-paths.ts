import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { PHASE_RESULT_LIMITS } from '@nathapp/fleet-protocol';
import { GitError, type Git } from '../git';

export interface ProtectedPathsInput {
  readonly git: Git;
  readonly repoDir: string;
  readonly startSha: string;
  readonly defaultSha: string;
  /** The commit the gates run on, and the one that is pushed. */
  readonly gatedSha: string;
  readonly patterns: readonly string[];
}

/** A replace ref the agent wrote must not decide what a commit holds. */
export const NO_REPLACE = { GIT_NO_REPLACE_OBJECTS: '1' } as const;
/** `icase`: a checkout on a disk that ignores case reads `Config.json` as `config.json`. */
const specsOf = (patterns: readonly string[]): string[] => patterns.map((pattern) => `:(glob,icase)${pattern}`);
/** `.gitmodules` is the branch's own file and must not hide a nested repository from a diff. */
const DIFF_ARGS = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none'] as const;
const LINK_MODES: readonly string[] = ['120000', '160000'];

const fields = (text: string): string[] => text.split('\0').filter((field) => field !== '');

/** The folders a pattern names before its first wildcard, lower case; '' when it starts with one. */
function prefixOf(pattern: string): string {
  const parts = pattern.split('/');
  const wild = parts.findIndex((part) => /[*?[\\]/.test(part));
  return parts.slice(0, wild < 0 ? parts.length : wild).join('/').toLowerCase();
}

/** A link or nested repository here can change what a protected path reads: it is above, at or below the prefix. */
function onTheWay(path: string, prefixes: readonly string[]): boolean {
  const lower = path.toLowerCase();
  return prefixes.some((prefix) => prefix === '' || lower === prefix || prefix.startsWith(`${lower}/`) || lower.startsWith(`${prefix}/`));
}

/**
 * Missions design §6: the protected paths whose content in `gatedSha` is neither that of the phase's start nor that
 * of the default branch, and the new or changed links and nested repositories that lead to one. Reads commits only.
 */
export async function protectedPathViolations(input: ProtectedPathsInput): Promise<string[]> {
  const { git, repoDir, startSha, defaultSha, gatedSha, patterns } = input;
  if (patterns.length === 0) return [];   // no pathspec would mean every path
  const options = { cwd: repoDir, env: NO_REPLACE };
  const prefixes = patterns.map(prefixOf);
  const changedSince = async (sha: string): Promise<string[]> => {
    const content = fields(await git.ok([...DIFF_ARGS, '--name-only', '-z', sha, gatedSha, '--', ...specsOf(patterns)], options));
    // `--raw -z` answers pairs: `:<old mode> <new mode> <old> <new> <status>`, then the path.
    const raw = fields(await git.ok([...DIFF_ARGS, '--raw', '-z', sha, gatedSha, '--'], options));
    const links = raw.filter((path, index) => index % 2 === 1 && LINK_MODES.includes(raw[index - 1]?.split(' ')[1] ?? '') && onTheWay(path, prefixes));
    return [...content, ...links];
  };
  const sinceDefault = new Set(await changedSince(defaultSha));
  return [...new Set((await changedSince(startSha)).filter((path) => sinceDefault.has(path)))].sort();
}

export interface UntrackedInput {
  readonly git: Git;
  readonly repoDir: string;
  readonly patterns: readonly string[];
}

/** Links and nested repositories git does not track, ignored ones included, on the way to a protected path. */
async function untrackedLinks({ git, repoDir, patterns }: UntrackedInput): Promise<string[]> {
  // A pattern that starts with a wildcard names no folder: every link of an installed dependency would be one.
  const prefixes = patterns.map(prefixOf).filter((prefix) => prefix !== '');
  if (prefixes.length === 0) return [];
  const roots = [...new Set(prefixes.map((prefix) => `:(icase,literal)${prefix.split('/')[0]}`))];
  const listed = fields(await git.ok(['ls-files', '--others', '-z', '--', ...roots], { cwd: repoDir }));
  const found = await Promise.all(listed.map(async (entry) => {
    const path = entry.replace(/\/$/, '');
    if (!onTheWay(path, prefixes)) return null;
    // A nested repository is listed as its folder, with a slash.
    return path !== entry || (await lstat(join(repoDir, path))).isSymbolicLink() ? path : null;
  }));
  return found.filter((path) => path !== null);
}

/** What is on disk, tracked by nothing, and would be read as protected: git ignores it, so no commit shows it. */
export async function untrackedProtected(input: UntrackedInput): Promise<string[]> {
  const { git, repoDir, patterns } = input;
  if (patterns.length === 0) return [];
  const files = fields(await git.ok(['ls-files', '--others', '-z', '--', ...specsOf(patterns)], { cwd: repoDir }));
  return [...new Set([...files, ...await untrackedLinks(input)])].sort();
}

/** So that an earlier job's leftovers are neither read by this phase nor counted against it. */
export async function removeUntrackedProtected(input: UntrackedInput): Promise<void> {
  const { git, repoDir, patterns } = input;
  if (patterns.length === 0) return;
  await git.ok(['clean', '-ffdx', '-q', '--', ...specsOf(patterns)], { cwd: repoDir });
  for (const path of await untrackedLinks(input)) await rm(join(repoDir, path), { recursive: true, force: true });
}

/** What the gated commit changed in `paths` since the start, cut to what a phase result may hold. */
export async function protectedDiff(input: { git: Git; repoDir: string; startSha: string; gatedSha: string; paths: readonly string[] }): Promise<string> {
  const { git, repoDir, startSha, gatedSha, paths } = input;
  const limit = PHASE_RESULT_LIMITS.maxDiffBytes;
  const specs = paths.slice(0, PHASE_RESULT_LIMITS.maxViolations).map((path) => `:(literal)${path}`);
  const args = [...DIFF_ARGS, '--no-color', startSha, gatedSha, '--', ...specs];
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

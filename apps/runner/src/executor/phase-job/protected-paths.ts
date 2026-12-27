import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { PHASE_RESULT_LIMITS } from '@nathapp/fleet-protocol';
import { GitError, type Git } from '../git';
import { PhaseStepError } from './phase-step-error';

export interface ProtectedPathsInput {
  readonly git: Git;
  readonly repoDir: string;
  readonly startSha: string;
  readonly defaultSha: string;
  /** The commit the gates run on, and the one that is pushed. */
  readonly gatedSha: string;
  readonly patterns: readonly string[];
  /** Names the repository when it is not that of `repoDir`. */
  readonly env?: Readonly<Record<string, string>>;
}

export const CHECK_FAILED = 'protected paths: check failed';
/** The most one listing of the disk may answer; more is a failed check, never an empty list. */
const MAX_LISTING_BYTES = 8 * 1024 * 1024;

/** A replace ref the agent wrote must not decide what a commit holds. */
export const NO_REPLACE = { GIT_NO_REPLACE_OBJECTS: '1' } as const;
/** `icase`: a checkout on a disk that ignores case reads `Config.json` as `config.json`. */
const specsOf = (patterns: readonly string[]): string[] => patterns.map((pattern) => `:(glob,icase)${pattern}`);
/** `.gitmodules` is the branch's own file and must not hide a nested repository from a diff. */
const DIFF_ARGS = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none'] as const;
const LINK_MODES: readonly string[] = ['120000', '160000'];

const fields = (text: string): string[] => text.split('\0').filter((field) => field !== '');

/** How a disk that ignores case and composition may read a name: `con\uFB01g` opens as `config`. */
const fold = (path: string): string => path.normalize('NFKC').toLowerCase();
const isAscii = (path: string): boolean => [...path].every((char) => char.charCodeAt(0) < 128);

/** The folders a pattern names before its first wildcard, folded. The assign parser admits none that starts with one. */
function prefixOf(pattern: string): string {
  const parts = pattern.split('/');
  const wild = parts.findIndex((part) => /[*?[\\{]/.test(part));
  return fold(parts.slice(0, wild < 0 ? parts.length : wild).join('/'));
}

const below = (path: string, prefix: string): boolean => path === prefix || path.startsWith(`${prefix}/`);

/** A link or nested repository here can change what a protected path reads: it is above, at or below the prefix. */
function onTheWay(path: string, prefixes: readonly string[]): boolean {
  const folded = fold(path);
  return prefixes.some((prefix) => below(folded, prefix) || prefix.startsWith(`${folded}/`));
}

/** A name outside ASCII that git's `icase` may not match and the disk still opens as a protected one. */
function foldsToProtected(path: string, patterns: readonly string[]): boolean {
  if (isAscii(path)) return false;
  const folded = fold(path);
  return patterns.some((pattern) => below(folded, prefixOf(pattern)) || new Bun.Glob(fold(pattern)).match(folded));
}

export interface LinksInput {
  readonly git: Git;
  readonly repoDir: string;
  readonly commit: string;
  readonly patterns: readonly string[];
}

/** The links and nested repositories `commit` holds on the way to, at or below a protected path. */
export async function linksOnTheWay({ git, repoDir, commit, patterns }: LinksInput): Promise<string[]> {
  const prefixes = patterns.map(prefixOf);
  // `<mode> <type> <sha>\t<path>`
  const listed = fields(await git.ok(['ls-tree', '-r', '-z', '--full-tree', commit], { cwd: repoDir, env: NO_REPLACE }));
  return listed.filter((entry) => LINK_MODES.includes(entry.slice(0, 6)))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1))
    .filter((path) => onTheWay(path, prefixes));
}

/**
 * Missions design §6: the protected paths whose content in `gatedSha` is neither that of the phase's start nor that
 * of the default branch, and the new or changed links and nested repositories that lead to one. Reads commits only.
 */
export async function protectedPathViolations(input: ProtectedPathsInput): Promise<string[]> {
  const { git, repoDir, startSha, defaultSha, gatedSha, patterns, env } = input;
  if (patterns.length === 0) return [];   // no pathspec would mean every path
  const options = { cwd: repoDir, env: { ...env, ...NO_REPLACE } };
  const prefixes = patterns.map(prefixOf);
  const changedSince = async (sha: string): Promise<string[]> => {
    const content = fields(await git.ok([...DIFF_ARGS, '--name-only', '-z', sha, gatedSha, '--', ...specsOf(patterns)], options));
    // `--raw -z` answers pairs: `:<old mode> <new mode> <old> <new> <status>`, then the path.
    const raw = fields(await git.ok([...DIFF_ARGS, '--raw', '-z', sha, gatedSha, '--'], options));
    const others = raw.filter((path, index) => index % 2 === 1
      && (foldsToProtected(path, patterns) || (LINK_MODES.includes(raw[index - 1]?.split(' ')[1] ?? '') && onTheWay(path, prefixes))));
    return [...content, ...others];
  };
  const sinceDefault = new Set(await changedSince(defaultSha));
  return [...new Set((await changedSince(startSha)).filter((path) => sinceDefault.has(path)))].sort();
}

export interface UntrackedInput {
  readonly git: Git;
  readonly repoDir: string;
  readonly patterns: readonly string[];
  /** Names the repository and work tree when they are not those of `repoDir`. */
  readonly env?: Readonly<Record<string, string>>;
  readonly maxListingBytes?: number;
}

async function listOthers(input: UntrackedInput, specs: readonly string[]): Promise<string[]> {
  const { git, repoDir, env, maxListingBytes = MAX_LISTING_BYTES } = input;
  const result = await git.run(['ls-files', '--others', '-z', '--', ...specs], { cwd: repoDir, env: { ...env }, maxStdoutBytes: maxListingBytes });
  if (result.code !== 0) throw new PhaseStepError(CHECK_FAILED);
  return fields(result.stdout);
}

/**
 * The paths on disk a pattern's fixed prefix may name, matched folded, one folder at a time: nothing beside the
 * prefix is read. A link, or a folder with its own `.git`, ends the way there.
 */
async function alongPrefix(repoDir: string, parts: readonly string[], at = ''): Promise<string[]> {
  const [part, ...rest] = parts;
  const entries = await readdir(join(repoDir, at), { withFileTypes: true });
  const found = await Promise.all(entries.filter((entry) => fold(entry.name) === part && entry.name !== '.git').map(async (entry) => {
    const path = at === '' ? entry.name : `${at}/${entry.name}`;
    if (rest.length === 0 || !entry.isDirectory()) return [path];
    const nested = await lstat(join(repoDir, path, '.git')).then(() => true, () => false);
    return nested ? [path] : alongPrefix(repoDir, rest, path);
  }));
  return found.flat();
}

/** Links and nested repositories git does not track, and names outside ASCII, on the way to or below a prefix. */
async function untrackedOnTheWay(input: UntrackedInput): Promise<string[]> {
  const { repoDir, patterns } = input;
  const prefixes = patterns.map(prefixOf);
  const roots = [...new Set((await Promise.all(prefixes.map((prefix) => alongPrefix(repoDir, prefix.split('/'))))).flat())];
  if (roots.length === 0) return [];
  const listed = await listOthers(input, roots.map((root) => `:(literal)${root}`));
  const found = await Promise.all(listed.map(async (entry) => {
    const path = entry.replace(/\/$/, '');
    if (foldsToProtected(path, patterns)) return path;
    if (!onTheWay(path, prefixes)) return null;
    // A nested repository is listed as its folder, with a slash.
    return path !== entry || (await lstat(join(repoDir, path))).isSymbolicLink() ? path : null;
  }));
  return found.filter((path) => path !== null);
}

/** What is on disk, tracked by nothing, and would be read as protected: git ignores it, so no commit shows it. */
export async function untrackedProtected(input: UntrackedInput): Promise<string[]> {
  if (input.patterns.length === 0) return [];
  const files = await listOthers(input, specsOf(input.patterns));
  return [...new Set([...files, ...await untrackedOnTheWay(input)])].sort();
}

/** So that an earlier job's leftovers are neither read by this phase nor counted against it. */
export async function removeUntrackedProtected(input: UntrackedInput): Promise<void> {
  for (const path of await untrackedProtected(input)) await rm(join(input.repoDir, path), { recursive: true, force: true });
}

/** What the gated commit changed in `paths` since the start, cut to what a phase result may hold. */
export async function protectedDiff(input: { git: Git; repoDir: string; startSha: string; gatedSha: string; paths: readonly string[]; env?: Readonly<Record<string, string>> }): Promise<string> {
  const { git, repoDir, startSha, gatedSha, paths, env } = input;
  const limit = PHASE_RESULT_LIMITS.maxDiffBytes;
  const specs = paths.slice(0, PHASE_RESULT_LIMITS.maxViolations).map((path) => `:(literal)${path}`);
  const args = [...DIFF_ARGS, '--no-color', startSha, gatedSha, '--', ...specs];
  const chunks: Uint8Array[] = [];
  let length = 0;
  const result = await git.run(args, {
    cwd: repoDir,
    env: { ...env, ...NO_REPLACE },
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

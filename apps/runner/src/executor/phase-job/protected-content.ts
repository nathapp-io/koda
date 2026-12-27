import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { inMirror, type Mirror } from './phase-mirror';
import { PhaseStepError } from './phase-step-error';
import { CHECK_FAILED, foldsToProtected, specsOf } from './protected-paths';

const fields = (text: string): string[] => text.split('\0').filter((field) => field !== '');
/** A command line has a limit. */
export const chunks = <T>(items: readonly T[], size = 200): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));
/** Attributes that make git read a file as something else than what is on disk. */
const REWRITING = ['ident', 'working-tree-encoding'] as const;

/** What `check-attr` says about a `!pattern` line of .gitattributes, which it ignores. */
const NEGATIVE_PATTERN_WARNING: readonly string[] = [
  'warning: Negative patterns are ignored in git attributes',
  "Use '\\!' for literal leading exclamation.",
];

/**
 * A listing that could not see everything says so on stderr only, so any word there is a failed check, apart from the
 * lines of `harmless`.
 */
export async function listOrFail(mirror: Mirror, args: readonly string[], harmless: readonly string[] = []): Promise<string[]> {
  const result = await mirror.git.run(args, inMirror(mirror));
  const said = result.stderr.split('\n').filter((line) => line !== '' && !harmless.includes(line));
  if (result.code !== 0 || said.length > 0) throw new PhaseStepError(CHECK_FAILED);
  return fields(result.stdout);
}

interface Tracked {
  readonly path: string;
  readonly sha: string;
}

/** The index entries a protected pattern names, by git's match or folded. Nested repositories are left out. */
async function protectedEntries(mirror: Mirror, patterns: readonly string[]): Promise<Tracked[]> {
  if (patterns.length === 0) return [];
  // `<mode> <sha> <stage>\t<path>`
  const parse = (entry: string) => ({ mode: entry.slice(0, 6), sha: entry.split(' ')[1] ?? '', path: entry.slice(entry.indexOf('\t') + 1) });
  const matched = (await listOrFail(mirror, ['ls-files', '-s', '-z', '--', ...specsOf(patterns)])).map(parse);
  const folded = (await listOrFail(mirror, ['ls-files', '-s', '-z'])).map(parse).filter((entry) => foldsToProtected(entry.path, patterns));
  const entries = [...matched, ...folded].filter((entry) => entry.mode !== '160000');
  return [...new Map(entries.map((entry) => [entry.path, entry])).values()];
}

/** The protected files whose bytes on disk are not those of their blob in the index. */
export async function rawDifferences(mirror: Mirror, patterns: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const chunk of chunks(await protectedEntries(mirror, patterns))) {
    const files = await Promise.all(chunk.map(async (entry) => ({ ...entry, file: (await lstat(join(mirror.repoDir, entry.path)).catch(() => null))?.isFile() === true })));
    found.push(...files.filter((entry) => !entry.file).map((entry) => entry.path));
    const present = files.filter((entry) => entry.file);
    if (present.length === 0) continue;
    const hashed = await mirror.git.ok(['hash-object', '--no-filters', '--', ...present.map((entry) => entry.path)], inMirror(mirror));
    const hashes = hashed.trim().split('\n');
    found.push(...present.filter((entry, index) => hashes[index] !== entry.sha).map((entry) => entry.path));
  }
  return found;
}

/** The paths at or below a protected pattern that carry `ident` or `working-tree-encoding`. */
async function rewritten(mirror: Mirror, paths: readonly string[]): Promise<string[]> {
  const found = new Set<string>();
  for (const chunk of chunks(paths)) {
    // `-z` answers triples: path, attribute, value.
    const answered = await listOrFail(mirror, ['check-attr', '-z', ...REWRITING, '--', ...chunk], NEGATIVE_PATTERN_WARNING);
    for (let index = 0; index + 2 < answered.length; index += 3) {
      if (!['unspecified', 'unset'].includes(answered[index + 2] ?? '')) found.add(answered[index] ?? '');
    }
  }
  return [...found];
}

export interface ContentInput {
  readonly mirror: Mirror;
  readonly patterns: readonly string[];
  /** Tracked by nothing, on disk. */
  readonly untracked: readonly string[];
  /** Paths whose bytes are those the untouched clone held. */
  readonly unchanged: ReadonlySet<string>;
}

/**
 * Protected files that a reader of the disk sees differently from the commit, with the mirror's index holding the
 * commit: an attribute that rewrites them, or bytes that are not the blob's.
 */
export async function contentViolations({ mirror, patterns, untracked, unchanged }: ContentInput): Promise<string[]> {
  if (patterns.length === 0) return [];
  const tracked = (await protectedEntries(mirror, patterns)).map((entry) => entry.path);
  const attributed = await rewritten(mirror, [...new Set([...tracked, ...untracked])]);
  const differing = (await rawDifferences(mirror, patterns)).filter((path) => !unchanged.has(path));
  return [...attributed, ...differing];
}

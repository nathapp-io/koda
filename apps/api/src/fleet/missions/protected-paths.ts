/** Missions design §6: the paths a phase may not change, and the patterns a mission may add to them. */

export const DEFAULT_PROTECTED_PATHS = [
  '.github/workflows/**',
  '.github/actions/**',
  '.gitlab-ci.yml',
  '.gitlab/**',
  '.nax/config.json',
  '.nax/config.local.json',
  '.nax/mono/**/config.json',
  '.nax/mono/**/config.local.json',
  '.nax/hooks.json',
  '.nax/plugins/**',
] as const;

export const PROTECTED_EXTRA_MAX_ENTRIES = 50;
export const PROTECTED_PATTERN_MAX_CHARS = 200;

/** A protected pattern starts with a folder or file name, so there is a place to look for it. */
const FIXED_FIRST_SEGMENT = /^[^/*?[\\{]+(\/|$)/;

export const hasControlCharacter = (value: string): boolean =>
  [...value].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);

/** Kept equal to the runner's rule (apps/runner/src/supervisor/phase-assign.ts). */
export function isProtectedPattern(pattern: string): boolean {
  return FIXED_FIRST_SEGMENT.test(pattern)
    && !pattern.startsWith(':')
    && !pattern.includes('\\')
    && !pattern.split('/').includes('..')
    && !hasControlCharacter(pattern);
}

/** The full list a mission stores: the defaults, then what the caller adds. */
export function mergeProtectedPaths(extra: readonly string[]): string[] {
  return [...new Set<string>([...DEFAULT_PROTECTED_PATHS, ...extra])];
}

/** As the runner folds a name: a disk that ignores case and composition opens both spellings. */
const fold = (value: string): string => value.normalize('NFKC').toLowerCase().toUpperCase().toLowerCase().normalize('NFKC');

type Token =
  | { kind: 'one'; test: (ch: string) => boolean }
  | { kind: 'star' }   // any run without a slash
  | { kind: 'dirs' }   // `**/`: any number of whole folders
  | { kind: 'rest' };  // a trailing `**`

const WILDCARD_RE = /[*?[]/;

function classToken(body: string): Token {
  const negated = body.startsWith('!') || body.startsWith('^');
  const set = negated ? body.slice(1) : body;
  const holds = (ch: string): boolean => {
    for (let i = 0; i < set.length; i += 1) {
      if (set[i + 1] === '-' && i + 2 < set.length) {
        if (ch >= set[i] && ch <= set[i + 2]) return true;
        i += 2;
      } else if (set[i] === ch) return true;
    }
    return false;
  };
  return { kind: 'one', test: (ch) => ch !== '/' && holds(ch) !== negated };
}

function tokenize(pattern: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    const atSegmentStart = i === 0 || pattern[i - 1] === '/';
    const close = ch === '[' ? pattern.indexOf(']', i + 2) : -1;
    if (atSegmentStart && pattern.startsWith('**/', i)) {
      tokens.push({ kind: 'dirs' });
      i += 3;
    } else if (atSegmentStart && pattern.slice(i) === '**') {
      tokens.push({ kind: 'rest' });
      i += 2;
    } else if (ch === '*') {
      tokens.push({ kind: 'star' });
      i += 1;
    } else if (ch === '?') {
      tokens.push({ kind: 'one', test: (c) => c !== '/' });
      i += 1;
    } else if (close !== -1) {
      tokens.push(classToken(pattern.slice(i + 1, close)));
      i = close + 1;
    } else {
      tokens.push({ kind: 'one', test: (c) => c === ch });
      i += 1;
    }
  }
  return tokens;
}

/** Where in `path` a match can stand after `token`, from where it could stand before. No backtracking. */
function advance(token: Token, path: string, from: readonly boolean[]): boolean[] {
  const to = new Array<boolean>(path.length + 1).fill(false);
  let open = false;
  for (let at = 0; at <= path.length; at += 1) {
    if (token.kind === 'one') {
      if (from[at] && at < path.length && token.test(path[at])) to[at + 1] = true;
      continue;
    }
    if (token.kind === 'star' && at > 0 && path[at - 1] === '/') open = false;
    if (token.kind === 'dirs') {
      to[at] = from[at] || (open && path[at - 1] === '/');
    }
    open = open || from[at];
    if (token.kind !== 'dirs') to[at] = open;
  }
  return to;
}

function matches(pattern: string, path: string): boolean {
  let reach = new Array<boolean>(path.length + 1).fill(false);
  reach[0] = true;
  for (const token of tokenize(pattern)) reach = advance(token, path, reach);
  return reach[path.length];
}

/** Whether a relative path lies in a protected pattern, read as git's `:(glob,icase)` pathspec reads it. */
export function matchesProtected(path: string, patterns: readonly string[]): boolean {
  const name = fold(path);
  return patterns.some((raw) => {
    const pattern = fold(raw.replace(/\/+$/, ''));
    // A pathspec without a wildcard names a folder's whole content too.
    if (!WILDCARD_RE.test(pattern) && name.startsWith(`${pattern}/`)) return true;
    return matches(pattern, name);
  });
}

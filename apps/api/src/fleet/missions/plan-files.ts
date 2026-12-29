import type { ForgeTreeEntry } from '../git-broker/forge-tree';

export const MAX_PLAN_FILES = 1_000;
export const PLAN_PATH_MAX_CHARS = 512;

function hasControlCharacter(path: string): boolean {
  return [...path].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
  });
}

export function selectPlanFiles(entries: readonly ForgeTreeEntry[]): { files: string[]; truncated: boolean } {
  const matches = entries
    .filter((entry) => entry.type === 'blob'
      && entry.path.toLowerCase().endsWith('.md')
      && entry.path.length <= PLAN_PATH_MAX_CHARS
      && !entry.path.includes('\\')
      && !hasControlCharacter(entry.path)
      && !entry.path.startsWith('docs/mission/'))
    .map(({ path }) => path)
    .sort((left, right) => left.localeCompare(right));
  return { files: matches.slice(0, MAX_PLAN_FILES), truncated: matches.length > MAX_PLAN_FILES };
}

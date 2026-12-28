import type { ForgeTreeEntry } from '../git-broker/forge-tree';
import { matchesProtected } from './protected-paths';

interface Input {
  mergeBase: readonly ForgeTreeEntry[];
  defaultHead: readonly ForgeTreeEntry[];
  head: readonly ForgeTreeEntry[];
  patterns: readonly string[];
}

/** Paths changed on the mission head relative to both the merge base and the current default head. */
export function protectedDifferences({ mergeBase, defaultHead, head, patterns }: Input): string[] {
  const baseByPath = new Map(mergeBase.map((entry) => [entry.path, entry.sha]));
  const defaultByPath = new Map(defaultHead.map((entry) => [entry.path, entry.sha]));
  const headByPath = new Map(head.map((entry) => [entry.path, entry.sha]));
  const paths = new Set([...baseByPath.keys(), ...defaultByPath.keys(), ...headByPath.keys()]);
  return [...paths].filter((path) => matchesProtected(path, patterns)
    && headByPath.get(path) !== baseByPath.get(path)
    && headByPath.get(path) !== defaultByPath.get(path)).sort();
}

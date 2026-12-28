import { describe, expect, it } from 'vitest';
import { protectedDifferences } from './protected-compare';
import type { ForgeTreeEntry } from '../git-broker/forge-tree';

const entry = (path: string, sha: string): ForgeTreeEntry => ({ path, type: 'blob', sha, size: 1 });
const compare = (mergeBase: ForgeTreeEntry[], defaultHead: ForgeTreeEntry[], head: ForgeTreeEntry[]) =>
  protectedDifferences({ mergeBase, defaultHead, head, patterns: ['.github/workflows/**'] });

describe('protectedDifferences', () => {
  it('AC-13: includes a head blob changed from both bases', () => expect(compare([entry('.github/workflows/ci.yml', 'base')], [entry('.github/workflows/ci.yml', 'default')], [entry('.github/workflows/ci.yml', 'head')])).toEqual(['.github/workflows/ci.yml']));
  it("AC-14: excludes a head blob equal to default even if merge base differs", () => expect(compare([entry('.github/workflows/ci.yml', 'base')], [entry('.github/workflows/ci.yml', 'same')], [entry('.github/workflows/ci.yml', 'same')])).toEqual([]));
  it('AC-15: includes a protected path removed from head', () => expect(compare([entry('.github/workflows/ci.yml', 'base')], [entry('.github/workflows/ci.yml', 'default')], [])).toEqual(['.github/workflows/ci.yml']));
});

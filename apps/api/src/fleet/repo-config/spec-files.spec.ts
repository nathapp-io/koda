import { describe, expect, it } from 'vitest';
import type { ForgeTreeEntry } from '../git-broker/forge-tree';
import { MAX_SPEC_FILES, selectSpecFiles } from './spec-files';

function entry(path: string, type: ForgeTreeEntry['type'] = 'blob'): ForgeTreeEntry {
  return { path, type, sha: 'sha', size: null };
}

describe('selectSpecFiles', () => {
  it('AC-1: selects feature and root .nax specs, excluding unrelated blobs', () => {
    const result = selectSpecFiles([entry('.nax/features/login/spec.md'), entry('.nax/specs/auth.md'), entry('.nax/features/login/prd.json'), entry('.nax/config.json')]);
    expect(result.files).toEqual([
      { path: '.nax/features/login/spec.md', feature: 'login' },
      { path: '.nax/specs/auth.md', feature: null },
    ]);
  });

  it('AC-2: reports an untruncated list below the limit', () => {
    expect(selectSpecFiles([entry('.nax/features/login/spec.md')]).truncated).toBe(false);
  });

  it('AC-3: drops tree entries', () => {
    expect(selectSpecFiles([entry('.nax/features/login/spec.md', 'tree')]).files).toEqual([]);
  });

  it('AC-4: drops nested .nax/specs paths', () => {
    expect(selectSpecFiles([entry('.nax/specs/old/auth.md')]).files).toEqual([]);
  });

  it('AC-5: drops feature names containing ..', () => {
    expect(selectSpecFiles([entry('.nax/features/a..b/spec.md')]).files).toEqual([]);
  });

  it('AC-6: drops feature names not starting with an alphanumeric character', () => {
    expect(selectSpecFiles([entry('.nax/features/-x/spec.md')]).files).toEqual([]);
  });

  it('AC-7: drops .nax/specs names containing a backslash', () => {
    expect(selectSpecFiles([entry('.nax/specs/a\\b.md')]).files).toEqual([]);
  });

  it('AC-8: sorts feature specs before sorted root .nax specs', () => {
    const result = selectSpecFiles([entry('.nax/specs/z.md'), entry('.nax/features/zeta/spec.md'), entry('.nax/specs/a.md'), entry('.nax/features/alpha/spec.md')]);
    expect(result.files.map(({ path }) => path)).toEqual(['.nax/features/alpha/spec.md', '.nax/features/zeta/spec.md', '.nax/specs/a.md', '.nax/specs/z.md']);
  });

  it('AC-9: limits 201 matching specs to MAX_SPEC_FILES', () => {
    const result = selectSpecFiles(Array.from({ length: MAX_SPEC_FILES + 1 }, (_, i) => entry(`.nax/features/feature-${String(i).padStart(3, '0')}/spec.md`)));
    expect(result.files).toHaveLength(200);
  });

  it('AC-10: marks a list truncated when more than 200 specs match', () => {
    const result = selectSpecFiles(Array.from({ length: MAX_SPEC_FILES + 1 }, (_, i) => entry(`.nax/features/feature-${String(i).padStart(3, '0')}/spec.md`)));
    expect(result.truncated).toBe(true);
  });
});

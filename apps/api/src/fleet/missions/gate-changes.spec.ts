import { describe, expect, it } from 'vitest';
import { gateChanges } from './gate-changes';
import type { ForgeChangedFile } from '../git-broker/forge-tree';

const file = (path: string, status: ForgeChangedFile['status'], patch: string | null = ''): ForgeChangedFile => ({ path, previousPath: null, status, patch });
const changes = (files: ForgeChangedFile[], extra: { capped?: boolean; protectedUnchecked?: boolean } = {}) => gateChanges({ files, capped: false, protectedUnchecked: false, ...extra });

describe('gateChanges', () => {
  it('AC-1: reports a removed test file', () => expect(changes([file('src/a.spec.ts', 'removed')])).toMatchObject([{ kind: 'deleted_test', path: 'src/a.spec.ts', id: 'C1' }]));
  it('AC-2: reports a test renamed to a non-test path', () => expect(changes([{ ...file('src/b.ts', 'renamed'), previousPath: 'src/b.spec.ts' }])).toMatchObject([{ kind: 'deleted_test', path: 'src/b.ts' }]));
  it('AC-3: reports an added skip marker', () => expect(changes([file('src/a.spec.ts', 'modified', "+it.skip('x', () => {});")]).map(x => x.kind)).toContain('skipped_test'));
  it('recognizes test filenames with multi-dot suffixes', () => expect(changes([file('src/a.test.d.ts', 'modified', "+it.skip('x', () => {});")]).map(x => x.kind)).toContain('skipped_test'));
  it('AC-4: ignores a removed skip marker', () => expect(changes([file('src/a.spec.ts', 'modified', "-it.skip('x', () => {});")]).map(x => x.kind)).not.toContain('skipped_test'));
  it('AC-5: reports fewer test declarations', () => expect(changes([file('src/a.spec.ts', 'modified', "-it('a');\n-it('b');\n+it('c');")]).map(x => x.kind)).toContain('fewer_tests'));
  it('AC-6: flags package.json', () => expect(changes([file('apps/web/package.json', 'modified')]).map(x => x.kind)).toContain('check_config'));
  it('AC-7: flags files under .nax', () => expect(changes([file('.nax/rules/review.md', 'added')]).map(x => x.kind)).toContain('check_config'));
  it('AC-8: flags .gitattributes', () => expect(changes([file('.gitattributes', 'modified')]).map(x => x.kind)).toContain('check_config'));
  it('AC-9: flags a modified test with no patch', () => expect(changes([file('src/a.spec.ts', 'modified', null)]).map(x => x.kind)).toContain('unreadable_diff'));
  it('AC-10: orders global uncertainty entries and numbers them', () => expect(changes([], { protectedUnchecked: true, capped: true })).toMatchObject([{ kind: 'protected_unchecked', path: null, id: 'C1' }, { kind: 'incomplete_list', path: null, id: 'C2' }]));
  it('AC-11: caps at 30 with more_changes last', () => {
    const files = Array.from({ length: 31 }, (_, i) => file(`dir${i}/package.json`, 'modified'));
    const result = changes(files);
    expect(result).toHaveLength(30);
    expect(result.at(-1)).toMatchObject({ kind: 'more_changes', path: null, id: 'C30' });
  });
  it('AC-12: orders kinds before file order', () => expect(changes([file('package.json', 'modified'), file('src/a.spec.ts', 'removed')]).map(x => x.kind)).toEqual(['deleted_test', 'check_config']));
  it('flags a named configuration renamed to an ordinary path', () => {
    const renamed: ForgeChangedFile = { ...file('apps/web/notes.md', 'renamed'), previousPath: 'apps/web/package.json' };
    expect(changes([renamed])).toEqual([{ id: 'C1', kind: 'check_config', path: 'apps/web/package.json' }]);
  });
  it('flags a .nax file renamed to an ordinary path', () => {
    const renamed: ForgeChangedFile = { ...file('docs/review.md', 'renamed'), previousPath: '.nax/rules/review.md' };
    expect(changes([renamed])).toEqual([{ id: 'C1', kind: 'check_config', path: '.nax/rules/review.md' }]);
  });
  it('flags a rename between two check configurations once', () => {
    const renamed: ForgeChangedFile = { ...file('.nax/b.md', 'renamed'), previousPath: '.nax/a.md' };
    expect(changes([renamed])).toEqual([{ id: 'C1', kind: 'check_config', path: '.nax/b.md' }]);
  });
});

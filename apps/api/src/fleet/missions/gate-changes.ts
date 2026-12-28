import type { ForgeChangedFile } from '../git-broker/forge-tree';
import type { GateChange, GateChangeKind } from './domain/mission.domain';

interface Input { files: readonly ForgeChangedFile[]; capped: boolean; protectedUnchecked: boolean }

const TEST_SEGMENTS = new Set(['test', 'tests', '__tests__', 'spec', 'e2e']);
const isTestFile = (path: string): boolean => {
  const normalized = path.replaceAll('\\', '/');
  const parts = normalized.split('/');
  const name = parts.at(-1) ?? '';
  return parts.slice(0, -1).some((part) => TEST_SEGMENTS.has(part))
    || /^[^/]+\.(?:test|spec)\..+$/.test(name)
    || /_test\.[^/]+$/.test(name)
    || /^test_.+\.py$/.test(name);
};

const SKIP_MARKERS = [
  '.skip(', '.only(', '.todo(', 'xit(', 'xdescribe(', 'xtest(', '@pytest.mark.skip',
  '@unittest.skip', 't.Skip(', '#[ignore', '@Disabled', '@Ignore',
];
const DECLARATION = /^\s*(?:it\(|it\.each\b|test\(|test\.each\b|def test_|async def test_|func Test|#\[test\]|@Test\b)/;
const addedLines = (patch: string): string[] => patch.split(/\r?\n/).filter((line) => line.startsWith('+') && !line.startsWith('+++')).map((line) => line.slice(1));
const removedLines = (patch: string): string[] => patch.split(/\r?\n/).filter((line) => line.startsWith('-') && !line.startsWith('---')).map((line) => line.slice(1));

const CONFIG_NAMES = [
  /^package\.json$/, /^turbo\.json$/, /^(?:Makefile|justfile)$/, /^tsconfig.*\.json$/,
  /^\.eslintrc.*$/, /^eslint\.config\..*$/, /^\.oxlintrc\.json$/, /^\.prettierrc.*$/,
  /^biome\.jsonc?$/, /^(?:vitest|vite|jest|playwright)\.config\..*$/, /^(?:pyproject\.toml|setup\.cfg|tox\.ini|pytest\.ini|mypy\.ini|ruff\.toml|\.ruff\.toml)$/,
  /^\.golangci\..*$/, /^(?:\.coveragerc|codecov\.yml|\.codecov\.yml|\.gitattributes|AGENTS\.md|AGENTS\.override\.md|CLAUDE\.md)$/,
];
const isCheckConfig = (path: string): boolean => path.replaceAll('\\', '/').startsWith('.nax/') || CONFIG_NAMES.some((pattern) => pattern.test(path.split('/').at(-1) ?? ''));

export function gateChanges({ files, capped, protectedUnchecked }: Input): GateChange[] {
  const byKind = new Map<GateChangeKind, (string | null)[]>();
  const add = (kind: GateChangeKind, path: string | null): void => {
    const entries = byKind.get(kind) ?? [];
    entries.push(path);
    byKind.set(kind, entries);
  };
  if (protectedUnchecked) add('protected_unchecked', null);
  if (capped) add('incomplete_list', null);
  for (const file of files) {
    const oldTest = file.previousPath !== null && isTestFile(file.previousPath);
    const newTest = isTestFile(file.path);
    const testFile = oldTest || newTest;
    if ((file.status === 'removed' && newTest) || (file.status === 'renamed' && oldTest && !newTest)) add('deleted_test', file.path);
    if (!testFile) continue;
    if ((file.status === 'modified' || file.status === 'renamed') && file.patch === null) add('unreadable_diff', file.path);
    if (file.patch !== null) {
      const added = addedLines(file.patch);
      if (added.some((line) => SKIP_MARKERS.some((marker) => line.includes(marker)))) add('skipped_test', file.path);
      const removedCount = removedLines(file.patch).filter((line) => DECLARATION.test(line)).length;
      const addedCount = added.filter((line) => DECLARATION.test(line)).length;
      if (removedCount > addedCount) add('fewer_tests', file.path);
    }
  }
  // A rename away from a check configuration removes it as surely as a change to one: both names count, once.
  for (const file of files) {
    const config = [file.path, file.previousPath].find((path): path is string => path !== null && isCheckConfig(path));
    if (config !== undefined) add('check_config', config);
  }
  const result: GateChange[] = [];
  const order: GateChangeKind[] = ['protected_unchecked', 'incomplete_list', 'deleted_test', 'skipped_test', 'fewer_tests', 'unreadable_diff', 'check_config'];
  for (const kind of order) for (const path of byKind.get(kind) ?? []) result.push({ id: `C${result.length + 1}`, kind, path });
  if (result.length > 30) return [...result.slice(0, 29), { id: 'C30', kind: 'more_changes', path: null }];
  return result;
}

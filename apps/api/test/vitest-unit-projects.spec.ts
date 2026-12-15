import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { ISOLATE_MARKER, MODULE_MOCKING, findModuleMockingUnitSpecs } from './vitest-db-projects';

const root = resolve(__dirname, '..');

/** The files Vitest selects with the real unit-mode config, without importing tests (`--filesOnly`). */
function listFiles(...args: string[]): { file: string; projectName: string }[] {
  return JSON.parse(execFileSync(process.execPath, [
    resolve(root, 'node_modules/vitest/vitest.mjs'),
    'list', '--filesOnly', '--json', '--exclude', 'test/integration/**', '--exclude', 'test/e2e/**', ...args,
  ], {
    cwd: root,
    env: { ...process.env, KODA_DB_TESTS: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  })) as { file: string; projectName: string }[];
}

const projectOf = (selected: { file: string; projectName: string }[], suffix: string) =>
  selected.find(({ file }) => file.endsWith(suffix))?.projectName;

describe('unit test project discovery', () => {
  it('selects every unit spec file once: shared cache, isolated module mocks, and tooling apart', () => {
    const selected = listFiles();
    const expected = ['src', 'test'].flatMap((dir) =>
      (readdirSync(resolve(root, dir), { recursive: true }) as string[])
        .map((file) => `${dir}/${file.replace(/\\/g, '/')}`)
        .filter((file) => file.endsWith('.spec.ts') && !/^test\/(integration|e2e)\//.test(file))
        .map((file) => resolve(root, file)),
    );

    expect(selected.map(({ file }) => file).sort()).toEqual(expected.sort());
    expect(projectOf(selected, '/src/auth/auth.service.spec.ts')).toBe('unit-shared');
    // vi.mock replaces a module for the whole module cache, so such a spec never shares one.
    expect(projectOf(selected, '/src/auth/auth.controller.spec.ts')).toBe('unit-isolated');
    expect(projectOf(selected, '/test/unit/tooling/deploy-script.spec.ts')).toBe('tooling');

    // The whole partition, not three examples: unit-isolated is exactly the detector's list, and nothing that
    // mocks modules is left sharing a cache.
    const inProject = (name: string) => selected.filter(({ projectName }) => projectName === name)
      .map(({ file }) => relative(root, file).replace(/\\/g, '/')).sort();
    expect(inProject('unit-isolated')).toEqual(findModuleMockingUnitSpecs(root).sort());
    expect(inProject('unit-shared').filter((file) => MODULE_MOCKING.test(readFileSync(resolve(root, file), 'utf8')))).toEqual([]);
    expect(inProject('tooling').every((file) => file.startsWith('test/unit/tooling/'))).toBe(true);
  }, 60_000);

  it.each([
    ['vi.mock(', "vi.mock('./a');"],
    ['a typed vi.mock', "vi.mock<typeof import('./a')>('./a');"],
    ['a call split across lines', "vi\n  .mock('./a');"],
    ['vi.doMock', "vi.doMock('./a');"],
    ['vi.doUnmock', "vi.doUnmock('./a');"],
    ['vi.unmock', "vi.unmock('./a');"],
    ['vi.resetModules', 'vi.resetModules();'],
  ])('the module-mocking detector sees %s', (_name, source) => {
    expect(MODULE_MOCKING.test(source)).toBe(true);
  });

  it.each([
    ['vi.fn', 'const f = vi.fn();'],
    ['vi.mocked', 'vi.mocked(f).mockReturnValue(1);'],
    ['vi.spyOn', "vi.spyOn(obj, 'm');"],
  ])('the module-mocking detector ignores %s', (_name, source) => {
    expect(MODULE_MOCKING.test(source)).toBe(false);
  });

  it('the isolate marker is a line comment naming its reason, and nothing else matches it', () => {
    expect(ISOLATE_MARKER.test('// @vitest-isolate: patches ts-morph before the service caches it')).toBe(true);
    expect(ISOLATE_MARKER.test('  // @vitest-isolate: reason')).toBe(true);
    expect(ISOLATE_MARKER.test('const s = "// @vitest-isolate: in a string";')).toBe(false);
    expect(ISOLATE_MARKER.test('// @vitest-isolate')).toBe(false);
  });

  it('puts a spec carrying the isolate marker in unit-isolated', () => {
    expect(findModuleMockingUnitSpecs(root)).toContain('src/code-intel/code-graph.batch.spec.ts');
  });

  it('keeps the tooling specs out of the unit run that `bun run test` selects', () => {
    const selected = listFiles('--project', 'unit-shared', '--project', 'unit-isolated');

    expect(selected.length).toBeGreaterThan(900);
    expect(selected.filter(({ file }) => file.includes('/test/unit/tooling/'))).toEqual([]);
  }, 60_000);
});

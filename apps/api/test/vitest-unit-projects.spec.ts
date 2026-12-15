import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';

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
    timeout: 30_000,
  })) as { file: string; projectName: string }[];
}

const projectOf = (selected: { file: string; projectName: string }[], suffix: string) =>
  selected.find(({ file }) => file.endsWith(suffix))?.projectName;

describe('unit test project discovery', () => {
  it('selects every unit spec file once: shared cache, isolated module mocks, and tooling apart', () => {
    const selected = listFiles();
    const expected = ['src', 'test'].flatMap((dir) =>
      (readdirSync(resolve(root, dir), { recursive: true }) as string[])
        .map((file) => file.replace(/\\/g, '/'))
        .filter((file) => file.endsWith('.spec.ts') && !/^(integration|e2e)\//.test(file))
        .map((file) => resolve(root, dir, file)),
    );

    expect(selected.map(({ file }) => file).sort()).toEqual(expected.sort());
    expect(projectOf(selected, '/src/auth/auth.service.spec.ts')).toBe('unit-shared');
    // vi.mock replaces a module for the whole module cache, so such a spec never shares one.
    expect(projectOf(selected, '/src/auth/auth.controller.spec.ts')).toBe('unit-isolated');
    expect(projectOf(selected, '/test/unit/tooling/deploy-script.spec.ts')).toBe('tooling');
  }, 30_000);

  it('keeps the tooling specs out of the unit run that `bun run test` selects', () => {
    const selected = listFiles('--project', 'unit-shared', '--project', 'unit-isolated');

    expect(selected.length).toBeGreaterThan(900);
    expect(selected.filter(({ file }) => file.includes('/test/unit/tooling/'))).toEqual([]);
  }, 30_000);
});

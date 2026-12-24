import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseBaseline } from '../../../scripts/type-check-spec';
import { jobBlock, readWorkflow, REPO_ROOT } from './helpers/workflow-steps';

const read = (path: string): string => readFileSync(join(REPO_ROOT, path), 'utf8');

/**
 * `type-check` leaves specs out. The spec type check holds the files that pass today to passing; these pin the parts
 * that would let it stop doing so unseen: not running, running plain tsc again, or a list that names a missing file.
 */
describe('CI spec type check', () => {
  const scripts = (JSON.parse(read('apps/api/package.json')) as { scripts: Record<string, string> }).scripts;

  it('runs in the quality job, after the type check that builds what it reads', () => {
    const quality = jobBlock(readWorkflow('ci.yml'), 'quality');
    const step = quality.indexOf('run: cd apps/api && bun run type-check:spec');
    expect(step).toBeGreaterThan(-1);
    expect(step).toBeGreaterThan(quality.indexOf('run: bun run type-check\n'));
  });

  it('checks against the list, and keeps the plain run under its own name', () => {
    expect(scripts['type-check:spec']).toBe('bun scripts/type-check-spec.ts');
    expect(scripts['type-check:spec:all']).toBe('tsc -p tsconfig.spec.json');
  });

  it('lists only files that exist, each once, in order', () => {
    const listed = parseBaseline(read('apps/api/type-check-spec.baseline.txt'));
    expect(listed).toEqual([...new Set(listed)].sort());
    expect(listed.filter((file) => !existsSync(join(REPO_ROOT, 'apps/api', file)))).toEqual([]);
  });
});

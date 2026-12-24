import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { jobBlock, readWorkflow, REPO_ROOT } from './helpers/workflow-steps';

/** `type-check` leaves specs out, so these pin what would let the spec type check stop running unseen. */
describe('CI spec type check', () => {
  it('runs in the quality job, after the type check that builds what it reads', () => {
    const quality = jobBlock(readWorkflow('ci.yml'), 'quality');
    const step = quality.indexOf('run: cd apps/api && bun run type-check:spec');
    expect(step).toBeGreaterThan(-1);
    expect(step).toBeGreaterThan(quality.indexOf('run: bun run type-check\n'));
  });

  it('checks every spec with plain tsc', () => {
    const { scripts } = JSON.parse(readFileSync(join(REPO_ROOT, 'apps/api/package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(scripts['type-check:spec']).toBe('tsc -p tsconfig.spec.json');
  });
});

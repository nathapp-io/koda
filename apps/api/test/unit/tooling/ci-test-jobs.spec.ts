import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { jobBlock as workflowJob } from './helpers/workflow-steps';

const repoRoot = join(__dirname, '../../../../..');
const workflow = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
const rootPackage = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
const apiPackage = JSON.parse(readFileSync(join(repoRoot, 'apps/api/package.json'), 'utf8')) as { scripts: Record<string, string> };

const jobBlock = (name: string): string => workflowJob(workflow, name);

describe('CI unit and tooling test jobs', () => {
  it('runs the unit suites in the test job, without the tooling specs, under a 15 minute limit', () => {
    const test = jobBlock('test');
    expect(test).toContain('bunx turbo run test -- --bail=1');
    expect(test).not.toContain('test:tooling');
    expect(test).toContain('timeout-minutes: 15');
  });

  it('runs the tooling specs in a job of their own whenever code changed', () => {
    const tooling = jobBlock('tooling');
    expect(tooling).toContain('needs: changes');
    expect(tooling).toContain("if: needs.changes.outputs.code == 'true'");
    expect(tooling).toContain('bunx turbo run test:tooling');
    // Vitest's global setup imports the generated Prisma client.
    expect(tooling).toContain('bun run db:generate');
    expect(tooling).toContain('timeout-minutes: 15');
  });

  it('keeps the tooling specs out of the api unit script and in the repo-wide test script', () => {
    expect(apiPackage.scripts['test']).toBe('vitest run --project unit-shared --project unit-isolated');
    expect(apiPackage.scripts['test:tooling']).toBe('vitest run --project tooling');
    expect(rootPackage.scripts['test']).toBe('turbo run test test:tooling');
  });
});

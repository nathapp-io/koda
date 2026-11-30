import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, jobBlock, readWorkflow, stepBody } from './helpers/workflow-steps';

/**
 * The runner ships on npm with every release (docs/superpowers/specs/2026-11-30-runner-npm-release-design.md):
 * one bundled entry, its npm dependencies installed by npm, the private fleet-protocol workspace inlined. The
 * pack smoke runs the packed tarball as npm users get it, in CI and again before the release publishes.
 */
const release = readWorkflow('release.yml');
const ci = readWorkflow('ci.yml');

interface RunnerManifest {
  private?: boolean;
  bin?: Record<string, string>;
  files?: string[];
  publishConfig?: { access?: string };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

const runner = JSON.parse(readFileSync(join(REPO_ROOT, 'apps/runner/package.json'), 'utf8')) as RunnerManifest;

describe('runner npm package manifest', () => {
  it('is public and installs a koda-runner bin from the bundled entry', () => {
    expect(runner.private).toBeUndefined();
    expect(runner.publishConfig?.access).toBe('public');
    expect(runner.bin).toEqual({ 'koda-runner': './dist/main.js' });
    expect(runner.files).toEqual(['dist']);
  });

  it('has no workspace dependency at runtime: fleet-protocol is bundled, so it is a dev dependency', () => {
    for (const spec of Object.values(runner.dependencies ?? {})) expect(spec).not.toMatch(/^workspace:/);
    expect(runner.dependencies).not.toHaveProperty('@nathapp/fleet-protocol');
    expect(runner.devDependencies).toHaveProperty('@nathapp/fleet-protocol');
  });

  it('declares the build and pack smoke scripts the workflows run', () => {
    expect(runner.scripts?.build).toBe('bun scripts/build-package.ts');
    expect(runner.scripts?.['pack:smoke']).toBe('bun scripts/pack-smoke.ts');
  });
});

describe('release workflow: runner job', () => {
  const job = jobBlock(release, 'runner');

  it('publishes from the tag with npm trusted publishing, like the cli job', () => {
    expect(job).toContain('needs: info');
    expect(job).toContain('environment: release');
    expect(job).toMatch(/permissions:\n\s+contents: read\n\s+id-token: write/);
    expect(job).toContain('ref: refs/tags/${{ needs.info.outputs.tag }}');
  });

  it('publishes nothing when the tag predates the npm package (a private runner manifest)', () => {
    const check = stepBody(release, '- name: Check npm for this runner version');
    expect(check).toContain("node -p \"require('./apps/runner/package.json').private === true\"");
    expect(check).toContain('echo "published=true" >> "$GITHUB_OUTPUT"');
  });

  it('skips a version that is already on npm', () => {
    expect(stepBody(release, '- name: Check npm for this runner version')).toContain('npm view "@nathapp/koda-runner@${VERSION}" version');
  });

  it('runs the pack smoke before staging, then stages from apps/runner under the channel tag', () => {
    const smoke = job.indexOf('bun run pack:smoke');
    const publish = job.indexOf('npm stage publish --access public --tag "$NPM_TAG" --provenance');
    expect(smoke).toBeGreaterThan(-1);
    expect(publish).toBeGreaterThan(smoke);
    expect(job).toContain('working-directory: apps/runner');
  });
});

// npm staged publishing: CI stages each package and a maintainer approves it with 2FA (RELEASING.md). The trusted
// publishers allow staging only, so a direct publish from CI would be refused.
describe('release workflow: npm packages are staged, never published directly', () => {
  it.each(['cli', 'runner'])('the %s job stages and never runs a direct npm publish', (name) => {
    const job = jobBlock(release, name);
    expect(job).toContain('npm stage publish --access public --tag "$NPM_TAG" --provenance');
    expect(job).not.toMatch(/run: npm publish/);
    expect(job).not.toMatch(/npm dist-tag/);
  });
});

describe('ci workflow: runner pack smoke', () => {
  it('the smoke job packs and installs the runner as npm users get it', () => {
    expect(jobBlock(ci, 'smoke')).toContain('run: cd apps/runner && bun run pack:smoke');
  });
});

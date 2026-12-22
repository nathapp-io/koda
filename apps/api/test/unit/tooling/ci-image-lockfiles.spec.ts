import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { jobBlock, readWorkflow, REPO_ROOT } from './helpers/workflow-steps';

const read = (path: string): string => readFileSync(join(REPO_ROOT, path), 'utf8');

/**
 * scripts/check-image-lockfiles.sh repeats the install steps of the image builds. These pin the parts that would let
 * it pass while an image still fails: not running, another turbo version, or a Dockerfile that installs differently.
 */
describe('CI image lockfile check', () => {
  const script = read('scripts/check-image-lockfiles.sh');
  const dockerfiles = { api: read('apps/api/Dockerfile'), web: read('apps/web/Dockerfile') };

  it('runs in the quality job', () => {
    expect(jobBlock(readWorkflow('ci.yml'), 'quality')).toContain('run: ./scripts/check-image-lockfiles.sh');
  });

  it('prunes with the turbo version the images use', () => {
    const locked = /"turbo": \["turbo@([^"]+)"/.exec(read('bun.lock'))?.[1];
    expect(locked).toBeDefined();
    for (const dockerfile of Object.values(dockerfiles)) expect(dockerfile).toContain(`ARG TURBO_VERSION=${locked}\n`);
  });

  it.each(['api', 'web'] as const)('repeats the %s image install steps', (app) => {
    expect(script).toContain(`check ${app} @nathapp/koda-${app}`);
    const installs = [...dockerfiles[app].matchAll(/bun install (--[a-z -]*[a-z])/g)].map(([, flags]) => flags);
    expect(installs).toEqual(app === 'api'
      ? ['--frozen-lockfile', '--lockfile-only', '--frozen-lockfile --production']
      : ['--frozen-lockfile', '--frozen-lockfile --production']);
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RELEASE_MANIFESTS } from '../../../../../scripts/lib/release-manifests';
import { REPO_ROOT } from './helpers/workflow-steps';

// The published packages release under one version (RELEASING.md), the runner included: it ships on npm with
// api, web and cli, so `koda-runner --version` and sync `daemonVersion` name the koda release it came from.
const WORKSPACES = ['apps/api', 'apps/cli', 'apps/runner', 'apps/web'];

function manifestVersion(dir: string): string {
  return (JSON.parse(readFileSync(join(REPO_ROOT, dir, 'package.json'), 'utf8')) as { version: string }).version;
}

describe('release version lockstep', () => {
  const rootVersion = manifestVersion('.');

  it.each(WORKSPACES)('%s/package.json carries the root version', (dir) => {
    expect(manifestVersion(dir)).toBe(rootVersion);
  });

  it.each(WORKSPACES)('bun.lock records %s at the root version', (dir) => {
    const lock = readFileSync(join(REPO_ROOT, 'bun.lock'), 'utf8');
    const escaped = dir.replace(/[/.]/g, '\\$&');
    const match = new RegExp(`"${escaped}": \\{\\s*"name": "[^"]+",\\s*"version": "([^"]+)"`).exec(lock);
    expect(match?.[1]).toBe(rootVersion);
  });

  it('the release command sets exactly the root, api, cli, runner and web manifests', () => {
    expect([...RELEASE_MANIFESTS]).toEqual(['package.json', ...WORKSPACES.map((dir) => `${dir}/package.json`)]);
  });
});

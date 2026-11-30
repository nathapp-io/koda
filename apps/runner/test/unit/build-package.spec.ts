import { expect, test } from 'bun:test';
import { packageBuildOptions } from '../../scripts/build-package';

const manifest = {
  dependencies: { '@nathapp/nax-agent': '0.94.5', commander: '^12.0.0' },
  devDependencies: { '@nathapp/fleet-protocol': 'workspace:*' },
};

test('every runtime dependency stays external, with its subpaths, so npm installs it', () => {
  const options = packageBuildOptions(manifest, '/repo/apps/runner');
  expect(options.external).toEqual(['@nathapp/nax-agent', '@nathapp/nax-agent/*', 'commander', 'commander/*']);
});

test('a workspace dev dependency is not external, so the bundle inlines it', () => {
  const options = packageBuildOptions(manifest, '/repo/apps/runner');
  expect(options.external).not.toContain('@nathapp/fleet-protocol');
});

test('builds one Bun entry with a bun shebang into dist/main.js', () => {
  const options = packageBuildOptions(manifest, '/repo/apps/runner');
  expect(options.entrypoints).toEqual(['/repo/apps/runner/src/main.ts']);
  expect(options.outdir).toBe('/repo/apps/runner/dist');
  expect(options.naming).toBe('main.js');
  expect(options.target).toBe('bun');
  expect(options.banner).toBe('#!/usr/bin/env bun');
});

test('a manifest without dependencies keeps nothing external', () => {
  expect(packageBuildOptions({}, '/r').external).toEqual([]);
});

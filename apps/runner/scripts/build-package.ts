/**
 * `bun run build`: the npm package entry, `dist/main.js` (docs/superpowers/specs/2026-11-30-runner-npm-release-design.md).
 * Every runtime dependency stays external so npm installs it; workspace packages (fleet-protocol) are inlined,
 * because they are private and never published. `build:binary` is the separate compiled-binary build.
 */
import { chmodSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

interface Manifest {
  readonly dependencies?: Readonly<Record<string, string>>;
}

export interface PackageBuildOptions {
  readonly entrypoints: string[];
  readonly outdir: string;
  readonly naming: string;
  readonly target: 'bun';
  readonly external: string[];
  readonly banner: string;
  readonly sourcemap: 'linked';
}

export function packageBuildOptions(manifest: Manifest, packageDir: string): PackageBuildOptions {
  const names = Object.keys(manifest.dependencies ?? {});
  return {
    entrypoints: [join(packageDir, 'src/main.ts')],
    outdir: join(packageDir, 'dist'),
    naming: 'main.js',
    target: 'bun',
    external: names.flatMap((name) => [name, `${name}/*`]),
    banner: '#!/usr/bin/env bun',
    sourcemap: 'linked',
  };
}

async function build(): Promise<void> {
  const packageDir = join(import.meta.dir, '..');
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as Manifest;
  const options = packageBuildOptions(manifest, packageDir);
  rmSync(options.outdir, { recursive: true, force: true });
  const result = await Bun.build(options);
  if (!result.success) {
    for (const message of result.logs) console.error(message);
    process.exit(1);
  }
  chmodSync(join(options.outdir, options.naming), 0o755);
}

if (import.meta.main) await build();

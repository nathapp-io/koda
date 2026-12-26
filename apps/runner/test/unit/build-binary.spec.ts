import { describe, expect, test } from 'bun:test';
import { buildArgs } from '../../scripts/build-binary';

describe('the compiled runner', () => {
  test.each([undefined, 'bun-linux-x64' as const])('reads no .env or bunfig.toml where it is started (target %s)', (target) => {
    const args = buildArgs(target);
    expect(args.slice(0, 4)).toEqual(['bun', 'build', './src/main.ts', '--compile']);
    expect(args).toContain('--no-compile-autoload-dotenv');
    expect(args).toContain('--no-compile-autoload-bunfig');
  });

  test('a release build names its target and its file after it', () => {
    expect(buildArgs('bun-linux-x64').slice(-2)).toEqual(['--target=bun-linux-x64', '--outfile=dist/koda-runner-linux-x64']);
    expect(buildArgs().at(-1)).toBe('--outfile=dist/koda-runner');
  });
});

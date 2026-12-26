import { afterAll, describe, expect, test } from 'bun:test';
import { chmod, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_NAX_OUTPUT_BYTES, createNaxCli, parseNaxJson } from '../../src/nax/nax-cli';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

const TOKEN_VARS = ['GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'GL_TOKEN', 'NAX_FORGE_TOKEN', 'NAX_FORGE_TOKEN_FILE', 'NAX_FORGE_LOGIN', 'NAX_FORGE_USER_ID'];
const FORGE_VARS = ['NAX_FORGE_TOKEN', 'NAX_FORGE_TOKEN_FILE', 'NAX_FORGE_LOGIN', 'NAX_FORGE_USER_ID'];
/** A stand-in nax that prints its argv, cwd and the variables the runner controls as one JSON object. */
const ECHO = `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), home: process.env.NAX_GLOBAL_CONFIG_DIR ?? null, tokens: ${JSON.stringify(TOKEN_VARS)}.filter((k) => process.env[k] !== undefined), a: process.env.A ?? null, forge: Object.fromEntries(${JSON.stringify(FORGE_VARS)}.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])) }));`;

async function script(body: string): Promise<string> {
  const path = join(await tmp.make('naxcli'), 'nax.ts');
  await writeFile(path, body);
  return path;
}

describe('createNaxCli (D96)', () => {
  test('runs naxCommand plus args in cwd, with NAX_GLOBAL_CONFIG_DIR and without any forge token variable', async () => {
    const path = await script(ECHO);
    const cwd = await tmp.make('cwd');
    const saved = process.env['GH_TOKEN'];
    process.env['GH_TOKEN'] = 'ghs_leak';
    try {
      const parsed = parseNaxJson(await createNaxCli(['bun', path], '/opt/naxhome').run(['config', '--json'], { cwd }));
      if (!parsed.ok) throw new Error(`unexpected ${parsed.code}`);
      expect(parsed.value).toMatchObject({ argv: ['config', '--json'], home: '/opt/naxhome', tokens: [] });
      expect(await realpath(parsed.value['cwd'] as string)).toBe(await realpath(cwd));
    } finally {
      if (saved === undefined) delete process.env['GH_TOKEN'];
      else process.env['GH_TOKEN'] = saved;
    }
  });
  test('US-004 AC-2: merges explicit environment overlays after the sanitized base environment', async () => {
    const path = await script(ECHO);
    const result = parseNaxJson(await createNaxCli(['bun', path], '/tmp').run(['--version'], { cwd: await tmp.make('cwd'), env: { A: '1', NAX_FORGE_LOGIN: 'explicit' } }));
    if (!result.ok) throw new Error(`unexpected ${result.code}`);
    expect(result.value['a']).toBe('1');
    expect(result.value['forge']).toEqual({ NAX_FORGE_LOGIN: 'explicit' });
  });
  test('US-004 AC-3: strips inherited forge identity without an explicit overlay', async () => {
    const path = await script(ECHO);
    const saved = process.env['NAX_FORGE_TOKEN'];
    process.env['NAX_FORGE_TOKEN'] = 'ambient-secret';
    try {
      const result = parseNaxJson(await createNaxCli(['bun', path], '/tmp').run(['--version'], { cwd: await tmp.make('cwd') }));
      if (!result.ok) throw new Error(`unexpected ${result.code}`);
      expect(result.value['forge']).toEqual({});
    } finally {
      if (saved === undefined) delete process.env['NAX_FORGE_TOKEN'];
      else process.env['NAX_FORGE_TOKEN'] = saved;
    }
  });
  test('Review focus 2: a nax that hangs is killed at the timeout and reported as NAX_TIMEOUT', async () => {
    const path = await script('setInterval(() => undefined, 1000);');
    const started = Date.now();
    const result = await createNaxCli(['bun', path], '/tmp', 300).run(['auth', 'list', '--json'], { cwd: await tmp.make('cwd') });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(parseNaxJson(result)).toEqual({ ok: false, code: 'NAX_TIMEOUT' });
  });
  test('a command that cannot be started is named by the name the client was given', async () => {
    const result = await createNaxCli(['/nonexistent/bun', 'nax.js'], '/tmp', 1_000, 'nax').run(['--version'], { cwd: await tmp.make('cwd') });
    expect(result.stderr).toBe('nax: not found');
  });
  test('a naxCommand that does not exist is exit 127 and NAX_NOT_FOUND, not a throw', async () => {
    const result = await createNaxCli(['/nonexistent/nax-binary'], '/tmp').run(['--version'], { cwd: await tmp.make('cwd') });
    expect(result.code).toBe(127);
    expect(parseNaxJson(result)).toEqual({ ok: false, code: 'NAX_NOT_FOUND' });
  });
  test('a present but non-executable nax is NAX_SPAWN_FAILED, not a missing nax', async () => {
    const path = join(await tmp.make('naxcli'), 'not-a-program');
    await writeFile(path, 'not a program\n', { mode: 0o644 });
    await chmod(path, 0o644);
    const result = await createNaxCli([path], '/tmp').run(['--version'], { cwd: await tmp.make('cwd') });
    expect(result.stderr).toMatch(/cannot start \(EACCES\)|permission denied/);
    expect(parseNaxJson(result)).toEqual({ ok: false, code: 'NAX_SPAWN_FAILED' });
  });
  test('a nax that prints more than the read budget is NAX_OUTPUT_TOO_LARGE, not a half-parsed document', async () => {
    const path = await script(`process.stdout.write('{"pad":"${'x'.repeat(MAX_NAX_OUTPUT_BYTES)}"}');`);
    const result = await createNaxCli(['bun', path], '/tmp', 20_000).run(['config', '--json'], { cwd: await tmp.make('cwd') });
    expect(result.tooLarge).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(MAX_NAX_OUTPUT_BYTES);
    expect(parseNaxJson(result)).toEqual({ ok: false, code: 'NAX_OUTPUT_TOO_LARGE' });
  });
});

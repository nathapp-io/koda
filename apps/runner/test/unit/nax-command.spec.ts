import { afterEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createMemoryLogger } from '../../src/logger';
import { neutralNaxCommand, resolveNaxCommand, systemNaxCommandDeps, type NaxCommandDeps } from '../../src/nax/nax-command';
import { createNaxCli } from '../../src/nax/nax-cli';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
afterEach(() => tmp.cleanup());

const FLAGS = ['--config=/dev/null', '--no-env-file'];
const BUN = '/usr/local/bin/bun';
const ENV_BUN = '#!/usr/bin/env bun';
/** The first two lines of the command nax installs since 0.96.25: a shell script that is JavaScript as a whole. */
const LAUNCHER = `#!/bin/sh\n':' //; exec bun --config=/dev/null --no-env-file "$0" "$@"\n`;
const WARNING = 'nax is not started through bun directly: it reads the Bun settings of the folder it runs in';

/** `nax` and `/opt/bin/nax` are links to one real file, which starts with `line`. */
const deps = (line: string | null, bun: string | null = BUN): NaxCommandDeps => ({
  which: (name) => (name === 'nax' || name === '/opt/bin/nax' ? '/opt/lib/nax/nax.js' : null),
  head: (path) => (path === '/opt/lib/nax/nax.js' ? line : null),
  bun: () => bun,
});

describe('neutralNaxCommand', () => {
  test('runs a Bun program found on PATH through bun, by its resolved file', () => {
    expect(neutralNaxCommand(['nax'], deps(ENV_BUN))).toEqual([BUN, ...FLAGS, '/opt/lib/nax/nax.js']);
  });

  test('keeps the arguments of the command after the file', () => {
    expect(neutralNaxCommand(['/opt/bin/nax', '--x'], deps(ENV_BUN))).toEqual([BUN, ...FLAGS, '/opt/lib/nax/nax.js', '--x']);
  });

  test('uses the interpreter a first line names by path', () => {
    expect(neutralNaxCommand(['nax'], deps('#!/opt/other/bun'))).toEqual(['/opt/other/bun', ...FLAGS, '/opt/lib/nax/nax.js']);
  });

  test('keeps the bun arguments of an `env -S` first line, before the file', () => {
    expect(neutralNaxCommand(['nax', '--x'], deps('#!/usr/bin/env -S bun --smol  --silent')))
      .toEqual([BUN, ...FLAGS, '--smol', '--silent', '/opt/lib/nax/nax.js', '--x']);
    expect(neutralNaxCommand(['nax'], deps('#!/usr/bin/env -S bun'))).toEqual([BUN, ...FLAGS, '/opt/lib/nax/nax.js']);
  });

  test('runs the launcher of nax 0.96.25 through bun, with each flag once', () => {
    expect(neutralNaxCommand(['nax', '--x'], deps(LAUNCHER))).toEqual([BUN, ...FLAGS, '/opt/lib/nax/nax.js', '--x']);
    expect(neutralNaxCommand(['nax'], deps(LAUNCHER.replace(' "$0"', ' --smol "$0"'))))
      .toEqual([BUN, ...FLAGS, '--smol', '/opt/lib/nax/nax.js']);
  });

  test('puts the flags directly after a bun executable', () => {
    expect(neutralNaxCommand(['/opt/bin/bun', '/src/nax.ts'], deps(null))).toEqual(['/opt/bin/bun', ...FLAGS, '/src/nax.ts']);
    expect(neutralNaxCommand(['bun', 'run', '/src/nax.ts'], deps(null))).toEqual(['bun', ...FLAGS, 'run', '/src/nax.ts']);
  });

  test.each([
    ['a shell script', ['nax'], '#!/bin/sh\nexec bun /opt/lib/nax/main.js "$@"\n'],
    ['a launcher that runs another file', ['nax'], LAUNCHER.replace('"$0"', '"$1"')],
    ['a binary', ['nax'], '\u007fELF\u0002\u0001'],
    ['a file that cannot be read', ['nax'], null],
    ['another program of `env -S`', ['nax'], '#!/usr/bin/env -S bunny'],
    ['a name that is not found', ['missing-nax'], ENV_BUN],
    ['a path relative to the folder nax starts in', ['./bin/nax'], ENV_BUN],
  ])('leaves %s unchanged', (_name, command, line) => {
    expect(neutralNaxCommand(command, deps(line))).toBe(command);
  });

  test('leaves the command unchanged when no bun is found', () => {
    const command = ['nax'];
    expect(neutralNaxCommand(command, deps(ENV_BUN, null))).toBe(command);
  });
});

/** A `nax` on a PATH of its own: a link to a Bun program, beside a link to this bun. */
async function installed(program: string, head = '#!/usr/bin/env bun\n') {
  const base = await realpath(await tmp.make('nax-command'));
  const binDir = join(base, 'bin');
  const file = join(base, 'lib', 'nax.ts');
  await mkdir(binDir);
  await mkdir(dirname(file));
  await writeFile(file, `${head}${program}`);
  await chmod(file, 0o755);
  await symlink(file, join(binDir, 'nax'));
  await symlink(process.execPath, join(binDir, 'bun'));
  return { base, binDir, file };
}

describe('resolveNaxCommand', () => {
  const warnings = (log: ReturnType<typeof createMemoryLogger>): string[] =>
    log.lines.filter((line) => line.level === 'warn').map((line) => line.message);

  test.each(['#!/usr/bin/env bun\n', LAUNCHER])('returns the command that uses the bun of the PATH, without a warning (%j)', async (head) => {
    const { binDir, file } = await installed('', head);
    const log = createMemoryLogger();
    expect(resolveNaxCommand(['nax'], log, binDir)).toEqual([join(binDir, 'bun'), ...FLAGS, file]);
    expect(warnings(log)).toEqual([]);
  });

  test.each([
    ['there is no bun on the PATH', ['nax']],
    ['nax is not found', ['missing-nax']],
    ['nax is a relative path', ['./nax']],
  ])('warns once, naming no path, when %s', async (_name, command) => {
    const { base, binDir } = await installed('');
    const bare = join(base, 'bare');
    await mkdir(bare);
    await symlink(join(binDir, 'nax'), join(bare, 'nax'));
    const log = createMemoryLogger();
    expect(resolveNaxCommand(command, log, bare)).toBe(command);
    expect(log.lines).toEqual([{ level: 'warn', message: WARNING, fields: {} }]);
  });
});

const PROGRAM = `
const child = () => Bun.spawn([process.execPath, 'child.ts'], { stdout: 'pipe' });
const marked = () => Bun.file('marker').exists();
const own = { marker: await marked(), variable: process.env.FROM_ENV_FILE ?? null };
const started = child();
const variable = (await new Response(started.stdout).text()).trim();
console.log(JSON.stringify({ own, child: { marker: await marked(), variable }, args: process.argv.slice(2) }));
`;

describe('a nax started through the command', () => {
  test.each([
    ['a Bun program', '#!/usr/bin/env bun\n'],
    ['the launcher', LAUNCHER],
  ])('%s reads neither bunfig.toml nor .env of its folder, while a bun it starts there reads both', async (_name, head) => {
    const { base, binDir } = await installed(PROGRAM, head);
    const folder = join(base, 'clone');
    await mkdir(folder);
    await writeFile(join(folder, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
    await writeFile(join(folder, 'preload.ts'), "await Bun.write('marker', 'loaded');\n");
    await writeFile(join(folder, '.env'), 'FROM_ENV_FILE=yes\n');
    await writeFile(join(folder, 'child.ts'), "console.log(process.env.FROM_ENV_FILE ?? '');\n");
    const command = neutralNaxCommand(['nax', '--x'], systemNaxCommandDeps(binDir));

    const result = await createNaxCli(command, join(base, 'naxhome')).run(['config'], { cwd: folder });

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      own: { marker: false, variable: null },
      child: { marker: true, variable: 'yes' },
      args: ['--x', 'config'],
    });
  });
});

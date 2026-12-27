import { closeSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import type { Logger } from '../logger';
import { NEUTRAL_BUN_FLAGS } from '../self-command';

/**
 * nax starts inside a clone, and Bun reads `bunfig.toml` and `.env` of the folder it starts in. The runner starts nax
 * with an empty Bun configuration and no `.env` file. The flags apply to that one Bun process: a `bun` that nax starts
 * in the clone reads the clone's settings as usual.
 */

export interface NaxCommandDeps {
  /** The real file behind a program name or absolute path, links resolved; null when there is none. */
  which(name: string): string | null;
  /** The start of a file, enough for its first two lines; null when it cannot be read. */
  head(path: string): string | null;
  /** The `bun` that `env` finds on nax's PATH; null when there is none. */
  bun(): string | null;
}

const HEAD_BYTES = 256;
/** `#!/usr/bin/env bun`, `#!/usr/bin/env -S bun <arguments>`, or a `bun` named by its path. */
const BUN_SHEBANG = /^#!\s*(?:\S*\/env\s+(?:bun|-S\s+bun(?<args>\s+.*?)?)|(?<path>\S*\/bun))\s*$/;
/**
 * The command nax installs since 0.96.25: a shell script on its first two lines, which starts bun on the same file, and
 * JavaScript as a whole. Only a script that runs itself (`"$0"`) is a Bun program.
 */
const BUN_LAUNCHER = /^#!\/bin\/sh\n':' \/\/; exec bun(?<args>(?: --\S+)*) "\$0" "\$@"(?:\n|$)/;

function readHead(path: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(HEAD_BYTES);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, length).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** `path` is the PATH the runner gives nax: its own. */
export function systemNaxCommandDeps(path: string = process.env['PATH'] ?? ''): NaxCommandDeps {
  return {
    which: (name) => {
      const found = Bun.which(name, { PATH: path });
      try {
        return found === null ? null : realpathSync(found);
      } catch {
        return null;
      }
    },
    head: readHead,
    bun: () => {
      const found = Bun.which('bun', { PATH: path });
      return found === null ? null : resolve(found);
    },
  };
}

/** How a file says it runs on bun: the interpreter it names, if any, and bun's own arguments; null for another program. */
function bunProgram(head: string): { readonly path?: string; readonly args: readonly string[] } | null {
  const match = BUN_SHEBANG.exec(head.split('\n')[0] ?? '') ?? BUN_LAUNCHER.exec(head);
  if (!match) return null;
  const args = match.groups?.['args']?.trim().split(/\s+/).filter((arg) => arg !== '' && !NEUTRAL_BUN_FLAGS.includes(arg)) ?? [];
  return { path: match.groups?.['path'], args };
}

/** The command with Bun told to read no settings; the same array when it is not a Bun program. */
export function neutralNaxCommand(naxCommand: readonly string[], deps: NaxCommandDeps = systemNaxCommandDeps()): readonly string[] {
  const [program, ...rest] = naxCommand;
  if (program === undefined) return naxCommand;
  if (basename(program) === 'bun') return [program, ...NEUTRAL_BUN_FLAGS, ...rest];
  // A relative path names a file in the folder nax starts in, which is not known here.
  if (program.includes('/') && !isAbsolute(program)) return naxCommand;
  const file = deps.which(program);
  const found = file === null ? null : bunProgram(deps.head(file) ?? '');
  if (file === null || found === null) return naxCommand;
  const bun = found.path ?? deps.bun();
  if (bun === null) return naxCommand;
  return [bun, ...NEUTRAL_BUN_FLAGS, ...found.args, file, ...rest];
}

/** The command every start of nax uses; a nax that stays as configured is reported, without its path. */
export function resolveNaxCommand(naxCommand: readonly string[], log: Logger, path?: string): readonly string[] {
  const command = neutralNaxCommand(naxCommand, systemNaxCommandDeps(path));
  if (command === naxCommand) log.warn('nax is not started through bun directly: it reads the Bun settings of the folder it runs in');
  return command;
}

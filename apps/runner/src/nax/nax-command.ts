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
  /** The first line of a file; null when it cannot be read. */
  firstLine(path: string): string | null;
  /** The `bun` that `env` finds on nax's PATH; null when there is none. */
  bun(): string | null;
}

const FIRST_LINE_BYTES = 256;
/** `#!/usr/bin/env bun`, `#!/usr/bin/env -S bun <arguments>`, or a `bun` named by its path. */
const BUN_SHEBANG = /^#!\s*(?:\S*\/env\s+(?:bun|-S\s+bun(?<args>\s+.*?)?)|(?<path>\S*\/bun))\s*$/;

function readFirstLine(path: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(FIRST_LINE_BYTES);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, length).toString('utf8').split('\n')[0] ?? null;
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
    firstLine: readFirstLine,
    bun: () => {
      const found = Bun.which('bun', { PATH: path });
      return found === null ? null : resolve(found);
    },
  };
}

/** The command with Bun told to read no settings; the same array when it is not a Bun program. */
export function neutralNaxCommand(naxCommand: readonly string[], deps: NaxCommandDeps = systemNaxCommandDeps()): readonly string[] {
  const [program, ...rest] = naxCommand;
  if (program === undefined) return naxCommand;
  if (basename(program) === 'bun') return [program, ...NEUTRAL_BUN_FLAGS, ...rest];
  // A relative path names a file in the folder nax starts in, which is not known here.
  if (program.includes('/') && !isAbsolute(program)) return naxCommand;
  const file = deps.which(program);
  const shebang = file === null ? null : BUN_SHEBANG.exec(deps.firstLine(file) ?? '');
  if (file === null || !shebang) return naxCommand;
  const bun = shebang.groups?.['path'] ?? deps.bun();
  if (bun === null) return naxCommand;
  const bunArgs = shebang.groups?.['args']?.trim().split(/\s+/) ?? [];
  return [bun, ...NEUTRAL_BUN_FLAGS, ...bunArgs, file, ...rest];
}

/** The command every start of nax uses; a nax that stays as configured is reported, without its path. */
export function resolveNaxCommand(naxCommand: readonly string[], log: Logger, path?: string): readonly string[] {
  const command = neutralNaxCommand(naxCommand, systemNaxCommandDeps(path));
  if (command === naxCommand) log.warn('nax is not started through bun directly: it reads the Bun settings of the folder it runs in');
  return command;
}

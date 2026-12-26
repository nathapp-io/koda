/** D84: how this runner runs again, as the service definition starts it. A compiled binary's entry lives under `/$bunfs/`. */
export function selfCommand(execPath: string = process.execPath, main: string = Bun.main): string[] {
  return main.startsWith('/$bunfs/') ? [execPath] : [execPath, main];
}

/** Bun reads `bunfig.toml` and `.env` of the folder it starts in; with these it reads neither. */
export const NEUTRAL_BUN_FLAGS: readonly string[] = ['--config=/dev/null', '--no-env-file'];

/**
 * D84: how git, the shims and nax run this runner again. They may start it inside a clone, so bun is told to read no
 * settings of that folder. A compiled binary takes no flags: its build reads none (`scripts/build-binary.ts`).
 */
export function helperCommand(execPath: string = process.execPath, main: string = Bun.main): string[] {
  const [program = execPath, ...entry] = selfCommand(execPath, main);
  return entry.length === 0 ? [program] : [program, ...NEUTRAL_BUN_FLAGS, ...entry];
}

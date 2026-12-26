/** `bun run build:binary` builds for this host; `bun run build:binary all` builds the three release targets. */
const TARGETS = ['bun-darwin-arm64', 'bun-darwin-x64', 'bun-linux-x64'] as const;

// The binary is started inside clones (git-cred, provider-cred, the shims): it reads no `.env` or `bunfig.toml` there.
const NO_AUTOLOAD = ['--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig'];

/** The command that compiles the runner for `target`, or for this host. */
export function buildArgs(target?: (typeof TARGETS)[number]): string[] {
  const suffix = target ? `-${target.replace('bun-', '')}` : '';
  return ['bun', 'build', './src/main.ts', '--compile', ...NO_AUTOLOAD, ...(target ? [`--target=${target}`] : []), `--outfile=dist/koda-runner${suffix}`];
}

if (import.meta.main) {
  for (const target of process.argv[2] === 'all' ? TARGETS : [undefined]) {
    const proc = Bun.spawn(buildArgs(target), { cwd: `${import.meta.dir}/..`, stdout: 'inherit', stderr: 'inherit' });
    if ((await proc.exited) !== 0) process.exit(1);
  }
}

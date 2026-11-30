/**
 * `bun run pack:smoke`: build, `npm pack`, install the tarball into an empty project from the registry, and run
 * the installed `koda-runner` (docs/superpowers/specs/2026-11-30-runner-npm-release-design.md D3). It tests what an
 * npm user gets, not the checkout. CI's smoke job and the release's runner job run it before anything publishes.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

interface PackedManifest {
  readonly version?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
}

const ALLOWED_FILE = /^(package\.json|README\.md|LICENSE|dist\/.+)$/;
const PRIVATE_IMPORT = /from\s*["']@nathapp\/fleet-protocol["']|import\(\s*["']@nathapp\/fleet-protocol["']\s*\)/;
const COMMANDS = ['run', 'enroll', 'status', 'install-service', 'uninstall-service'];

/** What is wrong with a packed tarball: its file list, its manifest and the bundle text. Empty when it is fine. */
export function packProblems(files: readonly string[], manifest: PackedManifest, bundle: string): string[] {
  const problems = files.filter((file) => !ALLOWED_FILE.test(file)).map((file) => `unexpected file in the tarball: ${file}`);
  if (!files.includes('dist/main.js')) problems.push('dist/main.js is missing from the tarball');
  for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
    if (spec.startsWith('workspace:')) problems.push(`dependency ${name} is ${spec}`);
  }
  if (PRIVATE_IMPORT.test(bundle)) problems.push('dist/main.js imports @nathapp/fleet-protocol');
  if (!bundle.startsWith('#!/usr/bin/env bun\n')) problems.push('dist/main.js has no #!/usr/bin/env bun line');
  return problems;
}

function run(argv: string[], cwd: string): string {
  const proc = Bun.spawnSync(argv, { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (proc.exitCode !== 0) {
    throw new Error(`${argv.join(' ')} failed (${proc.exitCode}): ${proc.stderr.toString().trim()}`);
  }
  return proc.stdout.toString();
}

function fail(message: string): never {
  console.error(`pack smoke: ${message}`);
  process.exit(1);
}

/**
 * The service an npm install would get runs bun with the installed entry. `install-service --print` changes nothing,
 * needs no root and returns before the preflight (no nax lookup), so it runs anywhere.
 */
function checkServiceUnit(bin: string, project: string, work: string): void {
  const entry = realpathSync(join(project, 'node_modules/@nathapp/koda-runner/dist/main.js'));
  const unit = run([bin, '--home', join(work, 'runner-home'), 'install-service', '--user', userInfo().username, '--path', '/usr/bin:/bin', '--print'], project);
  if (!unit.includes(entry)) fail(`install-service --print does not run the installed entry ${entry}:\n${unit}`);
}

async function smoke(): Promise<void> {
  const packageDir = join(import.meta.dir, '..');
  const work = mkdtempSync(join(tmpdir(), 'koda-runner-pack-'));
  try {
    run(['bun', 'run', 'build'], packageDir);
    const [packed] = JSON.parse(run(['npm', 'pack', '--json', '--pack-destination', work], packageDir)) as Array<{
      filename: string;
      files: Array<{ path: string }>;
    }>;
    if (!packed) fail('npm pack produced no tarball');
    const tarball = join(work, packed.filename);
    const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as PackedManifest;
    const bundle = readFileSync(join(packageDir, 'dist/main.js'), 'utf8');
    const problems = packProblems(packed.files.map((file) => file.path), manifest, bundle);
    if (problems.length > 0) fail(problems.join('; '));

    const project = join(work, 'project');
    run(['mkdir', project], work);
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'koda-runner-pack-smoke', private: true }));
    run(['bun', 'add', tarball], project);
    const bin = join(project, 'node_modules/.bin/koda-runner');
    const version = run([bin, '--version'], project).trim();
    if (version !== manifest.version) fail(`installed koda-runner --version is ${version}, expected ${manifest.version}`);
    const help = run([bin, '--help'], project);
    const missing = COMMANDS.filter((command) => !new RegExp(`^\\s+${command}\\b`, 'm').test(help));
    if (missing.length > 0) fail(`installed koda-runner --help lacks: ${missing.join(', ')}`);
    checkServiceUnit(bin, project, work);
    console.log(`pack smoke: ${packed.filename} installs and runs koda-runner ${version}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) await smoke();

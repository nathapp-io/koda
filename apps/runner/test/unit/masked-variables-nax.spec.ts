import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { NaxJobRulesCheck } from '../../src/capabilities/job-rules-check';
import { parseAllowWrite } from '../../src/capabilities/nax-json';
import { addMasksToJobProfile, jobProfilePath, writeJobProfile } from '../../src/executor/job-profile';
import { hostsOf, maskOverlay, withheldReason } from '../../src/executor/masked-variables';
import type { JobRow } from '../../src/journal/types';
import { createNaxCli, parseNaxJson, type NaxCli } from '../../src/nax/nax-cli';
import { git, isolateGit } from '../helpers/git-fixture';
import { makeTempDirs } from '../helpers/tmp';

/**
 * The written profile against the installed nax: a temporary nax home, a temporary repository and `nax config` only,
 * so nothing is billed. Skipped where nax is missing or too old to mask.
 */
const installedVersion = (): string => {
  if (Bun.which('nax') === null) return '';
  const result = Bun.spawnSync(['nax', '--version'], { env: { ...process.env, NAX_GLOBAL_CONFIG_DIR: '/nonexistent/koda-nax-version' } });
  return result.stdout.toString().trim();
};
const facts = { transport: 'native', allowedDomains: [], hasOwnMasks: false };
const version = installedVersion();
const canMask = withheldReason({ naxVersion: version, providerVault: true }, facts) === null;

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const DENIED = '/nonexistent/koda/identity.json';
const MASKED = [{ name: 'A_KEY', hosts: ['api.example.com'] }];
const job = { jobId: 'cjob1', assign: { profiles: [] } } as unknown as JobRow;

async function writeFiles(root: string, files: Readonly<Record<string, unknown>>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), JSON.stringify(content));
  }
}

async function world(allowWrite: readonly string[] = [], profileWrites: readonly string[] = allowWrite, sandbox: Readonly<Record<string, unknown>> = {}) {
  const base = await tmp.make('masks-nax');
  const repo = join(base, 'repo');
  const naxHome = join(base, 'naxhome');
  await writeFiles(repo, {
    '.nax/config.json': { name: 'masks-probe', execution: { sandbox: { network: { allowedDomains: ['registry.npmjs.org'] }, filesystem: { allowWrite }, ...sandbox } } },
    'packages/a/package.json': { name: 'a' },
  });
  await git(repo, 'init', '-q');
  const installed = createNaxCli(['nax'], naxHome);
  const nax: NaxCli = { run: (args, options) => installed.run(args, { ...options, env: { HOME: base } }) };
  await writeJobProfile(naxHome, job.jobId, join(base, 'out'), 'masks-probe', { denyRead: [DENIED], allowWrite: profileWrites, sandbox: true });
  const writable = async (): Promise<readonly string[] | null> => {
    const report = parseNaxJson(await nax.run(['config', '-d', repo, '--profile', 'koda-job-cjob1', '--json'], { cwd: repo }));
    return report.ok ? parseAllowWrite(report.value) : null;
  };
  const guard = (protectedPaths: readonly string[]) => ({ protectedPaths, workspaceRoot: join(base, 'ws') });
  return { repo, naxHome, nax, writable, guard, rules: new NaxJobRulesCheck({ nax }) };
}

describe.skipIf(!canMask)('a job profile with masks, resolved by the installed nax', () => {
  test('is accepted, holds both hosts, the read denies and the masks, and resolves the same from a package directory', async () => {
    const w = await world();
    const before = await w.rules.facts(job, w.repo);
    expect(before).toEqual({ ok: true, facts: { transport: 'native', allowedDomains: ['registry.npmjs.org'], hasOwnMasks: false } });
    const overlay = maskOverlay(MASKED, ['registry.npmjs.org']);
    await addMasksToJobProfile(w.naxHome, job.jobId, overlay);
    const required = { denyRead: [DENIED], sandbox: true, guard: w.guard([DENIED]), masks: { hosts: ['registry.npmjs.org', ...hostsOf(overlay)] } };
    const resolved = { ok: true, facts: { transport: 'native', allowedDomains: ['registry.npmjs.org', 'api.example.com'], hasOwnMasks: true } } as const;
    for (const dir of [w.repo, join(w.repo, 'packages', 'a')]) {
      expect(await w.rules.check(job, dir, required)).toEqual({ ok: true });
      expect(await w.rules.facts(job, dir)).toEqual(resolved);
    }
  }, 60_000);

  test('reports the writable paths as written, which the rules check then judges', async () => {
    const written = ['~/koda-absent-cache', 'build', '../naxhome'];
    const w = await world(written);
    expect(await w.writable()).toEqual(written);
    const required = { denyRead: [DENIED], sandbox: true, guard: w.guard([DENIED]) };
    expect(await w.rules.check(job, w.repo, required)).toEqual({ ok: false, reason: 'sandbox rules not applied', setting: 'execution.sandbox.filesystem.allowWrite' });
  }, 60_000);

  test('takes the profile\'s list in place of the repository\'s, an empty one too', async () => {
    for (const profile of [[], ['build']]) {
      const w = await world(['../naxhome', '~'], profile);
      expect(await w.writable()).toEqual(profile);
      const required = { denyRead: [DENIED], sandbox: true, guard: w.guard([DENIED]) };
      expect(await w.rules.check(job, w.repo, required)).toEqual({ ok: true });
    }
  }, 60_000);

  test('takes the profile\'s allow-list and masks in place of the repository\'s', async () => {
    // nax refuses a mask for a host outside the allow-list, so a config that resolves holds no mask of the repository's.
    const own = { network: { allowedDomains: ['repo.example.com'] }, credentials: { maskedEnv: [{ name: 'REPO_KEY', injectHosts: ['repo.example.com'] }] } };
    const w = await world([], [], own);
    const overlay = maskOverlay(MASKED, ['registry.npmjs.org']);

    // With the allow-list alone the repository's mask is still there, for a host that the list no longer holds.
    const path = jobProfilePath(w.naxHome, job.jobId);
    const written = JSON.parse(await readFile(path, 'utf8')) as { execution: { sandbox: Record<string, unknown> } };
    const listed = { ...written.execution.sandbox, network: { allowedDomains: overlay.allowedDomains } };
    await writeFile(path, JSON.stringify({ ...written, execution: { ...written.execution, sandbox: listed } }));
    expect((await w.rules.facts(job, w.repo)).ok).toBe(false);
    await addMasksToJobProfile(w.naxHome, job.jobId, overlay);

    expect(await w.rules.facts(job, w.repo))
      .toEqual({ ok: true, facts: { transport: 'native', allowedDomains: ['registry.npmjs.org', 'api.example.com'], hasOwnMasks: true } });
  }, 60_000);
});

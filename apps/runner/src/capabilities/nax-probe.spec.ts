import { afterAll, describe, expect, test } from 'bun:test';
import { normaliseCatalog, type Catalog } from '@nathapp/nax-ai';
import type { RunnerCapabilities, ThreadAcpOffer } from '@nathapp/fleet-protocol';
import type { OpenedBackend, SessionBackend } from '@nathapp/nax-agent';
import type { AcpBackendOptions, LaunchCandidateKind } from '@nathapp/nax-agent-acp/client';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NaxUnavailableError } from '../nax/nax-cli';
import { FakeNaxCli, TIMED_OUT, naxError, type FakeRequirements } from '../../test/helpers/fake-nax-cli';
import { makeTempDirs } from '../../test/helpers/tmp';
import { probeAcpAgents, type AcpAgentProbe, type AcpProbeDeps } from './acp-agent-probe';
import { createAcpOfferMemory } from './acp-offer-memory';
import { cursorModelVariants } from './acp-model-variants';
import { createAcpModelVariantStore, type AcpModelVariantStore } from './acp-model-variant-store';
import { boundReport, MAX_REPORT_BYTES, NaxCapabilityProbe, listProfileNames } from './nax-probe';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());
const clock = () => new Date('2026-10-01T00:00:00.000Z');
const NATIVE: FakeRequirements = { transport: 'native', providers: [], sandbox: false };

const catalogWith = (id: string) => normaliseCatalog([{
  id: 'openai-codex', baseUrl: 'https://example.invalid', auth: { kind: 'api-key' as const }, defaultProtocol: 'openai-completions',
  models: [{ id, protocol: 'openai-completions', supportsTools: true, pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, thinkingLevels: [] }],
}]);

describe('NaxCapabilityProbe native catalog (US-004)', () => {
  test('AC-1/2: reports configured models separately from eligible catalog models', async () => {
    const home = await naxHome([]);
    await writeFile(join(home, 'config.json'), JSON.stringify({ models: { native: { balanced: 'openai-codex/configured' } } }));
    const { capabilities } = await probeWith(home, new FakeNaxCli({ auth: [{ providerId: 'openai-codex', available: true }] }), ['git', 'gh'], undefined, async () => true, async () => catalogWith('c')).run();
    expect(capabilities.threadBackends?.native).toEqual(['openai-codex/configured']);
    expect(capabilities.threadNativeCatalog).toEqual(['openai-codex/configured', 'openai-codex/c']);
    expect(capabilities.threadNativeCatalog?.at(-1)).toBe('openai-codex/c');
  });

  test('AC-3: omits the catalog when it adds no model beyond configured models', async () => {
    const home = await naxHome([]);
    await writeFile(join(home, 'config.json'), JSON.stringify({ models: { native: { balanced: 'openai-codex/c' } } }));
    const { capabilities } = await probeWith(home, new FakeNaxCli({ auth: [{ providerId: 'openai-codex', available: true }] }), ['git', 'gh'], undefined, async () => true, async () => catalogWith('c')).run();
    expect(capabilities.threadBackends?.native).toEqual(['openai-codex/c']);
    expect('threadNativeCatalog' in capabilities).toBe(false);
  });

  test('AC-4/5: keeps configured models and warns when loading the catalog fails', async () => {
    const home = await naxHome([]);
    await writeFile(join(home, 'config.json'), JSON.stringify({ models: { native: { balanced: 'openai-codex/configured' } } }));
    const { capabilities, warnings } = await probeWith(home, new FakeNaxCli({ auth: [{ providerId: 'openai-codex', available: true }] }), ['git', 'gh'], undefined, async () => true, async () => { throw new Error('offline'); }).run();
    expect(capabilities.threadBackends?.native).toEqual(['openai-codex/configured']);
    expect('threadNativeCatalog' in capabilities).toBe(false);
    expect(warnings).toContain('native model catalog unavailable: offline');
  });

  test('AC-6/7: sheds catalog suffix first without changing profiles or credentials', () => {
    const profiles = { keep: { protocol: 'native' as const, providers: ['openai-codex'], sandbox: false } };
    const credentials = [{ providerId: 'openai-codex', available: true, stored: null, ambient: false }];
    const catalog = Array.from({ length: 100 }, (_, i) => `openai-codex/${String(i).padStart(3, '0')}-${'x'.repeat(900)}`);
    const caps = { nax: { version: '0.83.1', protocols: ['native' as const] }, sandbox: { available: true, probedAt: clock().toISOString() }, profiles, credentials, threadBackends: { native: [], acp: [] }, threadNativeCatalog: catalog, tools: { git: true, gh: true, glab: false }, executors: ['host' as const] } as RunnerCapabilities;
    const { capabilities, warnings } = boundReport(caps);
    expect(Buffer.byteLength(JSON.stringify(capabilities))).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(capabilities.profiles).toEqual(profiles);
    expect(capabilities.credentials).toEqual(credentials);
    expect(capabilities.threadNativeCatalog?.length).toBeGreaterThan(0);
    expect(capabilities.threadNativeCatalog?.length).toBeLessThan(catalog.length);
    expect(warnings).toEqual([`reported ${capabilities.threadNativeCatalog?.length} of ${catalog.length} native catalog models: the report would exceed the server's ${MAX_REPORT_BYTES}-byte cap`]);
  });

  /**
   * Branch review B1 (US-004 AC-6): a provider this machine can serve but no profile needs is thread-only — the catalog
   * lists its models, so the API places a thread on them, and `threadNativeModels` reads the credential to decide the
   * provider is eligible. Dropping it with the catalog alone already within the cap would make an admitted thread answer
   * `model_unknown`, so credential shedding waits until the report is still over after the catalog went.
   */
  test('AC-6 regression: a catalog shed down to the cap keeps an available credential no profile needs', () => {
    const profiles = { keep: { protocol: 'native' as const, providers: ['openai-codex'], sandbox: false } };
    const credentials = [
      { providerId: 'openai-codex', available: true, stored: null, ambient: false },
      { providerId: 'anthropic', available: true, stored: null, ambient: false },
    ];
    const catalog = Array.from({ length: 100 }, (_, i) => `openai-codex/${String(i).padStart(3, '0')}-${'x'.repeat(900)}`);
    const caps = { nax: { version: '0.83.1', protocols: ['native' as const] }, sandbox: { available: true, probedAt: clock().toISOString() }, profiles, credentials, threadBackends: { native: [], acp: [] }, threadNativeCatalog: catalog, tools: { git: true, gh: true, glab: false }, executors: ['host' as const] } as RunnerCapabilities;
    const { capabilities, warnings } = boundReport(caps);
    expect(Buffer.byteLength(JSON.stringify(capabilities))).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(capabilities.credentials).toEqual(credentials);
    expect(capabilities.profiles).toEqual(profiles);
    expect(capabilities.threadNativeCatalog?.length).toBeGreaterThan(0);
    expect(capabilities.threadNativeCatalog?.length).toBeLessThan(catalog.length);
    expect(warnings).toEqual([`reported ${capabilities.threadNativeCatalog?.length} of ${catalog.length} native catalog models: the report would exceed the server's ${MAX_REPORT_BYTES}-byte cap`]);
  });

  test('AC-8: removes the catalog completely then sheds profiles if the report remains oversized', () => {
    const catalog = ['openai-codex/c'];
    const profiles = { huge: { protocol: 'native' as const, providers: [], sandbox: false, description: 'x'.repeat(MAX_REPORT_BYTES) } };
    const caps = { nax: { version: '0.83.1', protocols: ['native' as const] }, sandbox: { available: true, probedAt: clock().toISOString() }, profiles, credentials: [], threadBackends: { native: [], acp: [] }, threadNativeCatalog: catalog, tools: { git: true, gh: true, glab: false }, executors: ['host' as const] } as RunnerCapabilities;
    const { capabilities, warnings } = boundReport(caps);
    expect('threadNativeCatalog' in capabilities).toBe(false);
    expect(capabilities.profiles).toEqual({});
    expect(Buffer.byteLength(JSON.stringify(capabilities))).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(warnings.some((warning) => warning.startsWith('reported 0 of 1 native catalog models:'))).toBe(true);
    expect(warnings.some((warning) => warning.startsWith('reported 0 of 1 profiles:'))).toBe(true);
  });
});

describe('NaxCapabilityProbe restart (operator-actions US-008)', () => {
  // The runner restarts itself only under a service manager; a runner started by hand would stay down, so it
  // reports no `restart` and the API never asks it.
  test('AC-2: reports restart: true when it was built as supervised', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli(), undefined, undefined, undefined, undefined, undefined, true).run();
    expect(capabilities.restart).toBe(true);
  });

  test('AC-2: carries no restart key when it was not built as supervised', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect('restart' in capabilities).toBe(false);
  });
});

describe('NaxCapabilityProbe thread images (US-011)', () => {
  test('AC-8 advertises thread image support', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect(capabilities.threadImages).toBe(true);
  });

  test('US-008 AC-4 advertises the thread MCP composer capability', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect(capabilities.threadMcpComposer).toBe(true);
  });

  test('US-017 AC-1: advertises thread MCP OAuth support', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect(capabilities.threadMcpOAuth).toBe(true);
  });

  test('US-009 AC-8 advertises thread MCP support', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect(capabilities.threadMcp).toBe(true);
  });

  test('mock-publish advertises threadMocks support', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect(capabilities.threadMocks).toBe(true);
  });

  test('US-009 AC-11 advertises threadPublishPr support', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect(capabilities.threadPublishPr).toBe(true);
  });
});

describe('NaxCapabilityProbe thread spec versions (US-004)', () => {
  test('AC-10: advertises threadSpecVersions support', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect(capabilities.threadSpecVersions).toBe(true);
  });
});
const TG_FAILED = { plugin: 'telegram', status: 'failed', code: 'TELEGRAM_NOT_CONFIGURED', message: 'Telegram plugin requires botToken and chatId' };

async function naxHome(profiles: readonly string[]): Promise<string> {
  const home = await tmp.make('probe');
  await mkdir(join(home, 'profiles'), { recursive: true });
  for (const name of profiles) await writeFile(join(home, 'profiles', `${name}.json`), '{}');
  return home;
}

function probeWith(home: string, nax: FakeNaxCli, have: readonly string[] = ['git', 'gh'], acpProbe?: AcpAgentProbe, vaultHelper?: () => Promise<boolean>, loadCatalog?: () => Promise<Catalog>, acpModelVariants?: AcpModelVariantStore, supervised?: boolean, listsMarkedProcesses?: () => Promise<boolean>) {
  const removed: string[] = [];
  const empty = join(home, 'empty');
  const prober = new NaxCapabilityProbe({
    nax, naxHome: home, now: clock, toolWorks: async (command) => have.includes(command),
    ...(acpProbe === undefined ? {} : { acpProbe }),
    ...(vaultHelper === undefined ? {} : { vaultHelper }),
    ...(acpModelVariants === undefined ? {} : { acpModelVariants }),
    ...(supervised === undefined ? {} : { supervised }),
    ...(listsMarkedProcesses === undefined ? {} : { listsMarkedProcesses }),
    loadCatalog: loadCatalog ?? (async () => normaliseCatalog([])),
    makeEmptyDir: async () => {
      await mkdir(empty, { recursive: true });
      return { dir: empty, remove: async () => { removed.push(empty); } };
    },
  });
  return { run: () => prober.probe(), removed, empty };
}

describe('operator-leftovers US-008', () => {
  test('AC-1: advertises leftovers when marked processes can be listed', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], undefined, undefined, undefined, undefined, undefined, async () => true).run();
    expect(capabilities.leftovers).toBe(true);
  });

  test('AC-2: omits leftovers when marked process listing is unavailable', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], undefined, undefined, undefined, undefined, undefined, async () => false).run();
    expect('leftovers' in capabilities).toBe(false);
  });

  test('AC-3: omits leftovers when no marked process listing probe is supplied', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect('leftovers' in capabilities).toBe(false);
  });
});

describe('US-008 botRulings', () => {
  test('AC-11 advertises rulings only with successful help and token safety', async () => {
    const home = await naxHome([]);
    for (const [stdout, code, timedOut, safe, expected] of [
      ['--decisions --full --rulings', 0, false, true, true],
      ['--decisions --full', 0, false, true, false],
      ['--rulings', 0, false, true, false],
      ['--decisions --rulings', 1, false, true, false],
      ['--decisions --rulings', 0, true, true, false],
      ['--decisions --rulings', 0, false, false, false],
    ] as const) {
      const nax = new FakeNaxCli({ botReview: { code, stdout, stderr: '', timedOut }, k0Version: { code: safe ? 1 : 0, stdout: '0.83.1', stderr: safe ? 'NAX_FORGE_TOKEN is not supported' : '', timedOut: false } });
      const { capabilities } = await probeWith(home, nax).run();
      expect(capabilities.botRulings).toBe(expected ? true : undefined);
    }
  });
});

describe('NaxCapabilityProbe agents run (fleet-agent-job US-007)', () => {
  const TASK_FILE_HELP = { code: 0, stdout: 'Usage: nax agents run --task-file <path> [--model <alias>]', stderr: '', timedOut: false };

  const missingTask = 'pass exactly one of --task or --task-file';
  const missingAgent = 'agent koda-probe-missing not found; see nax agents';
  test.each([
    [missingTask, missingAgent, true],
    ['agent explore not found; see nax agents', missingAgent, undefined],
    [missingTask, missingTask, undefined],
  ] as const)('probes explore without a task: %s, control: %s', async (stderr, control, expected) => {
    const home = await naxHome([]);
    const nax = new FakeNaxCli({
      agentsRun: TASK_FILE_HELP,
      explore: { code: 2, stdout: '', stderr, timedOut: false },
      missingAgent: { code: 2, stdout: '', stderr: control, timedOut: false },
    });
    expect((await probeWith(home, nax).run()).capabilities.builtinExplore).toBe(expected);
    const trust = nax.calls.find(call => call.args[0] === 'trust' && call.args[1] === 'add');
    const probe = nax.calls.find(call => call.args[2] === 'explore');
    expect(trust?.env?.['NAX_GLOBAL_CONFIG_DIR']).toBeDefined();
    expect(trust?.env?.['NAX_GLOBAL_CONFIG_DIR']).not.toBe(home);
    expect(probe?.env).toEqual(trust?.env);
  });

  test('AC-1: reports agentsRun when agents run --help exits 0 naming --task-file', async () => {
    const home = await naxHome([]);
    const nax = new FakeNaxCli({ agentsRun: TASK_FILE_HELP });
    const { capabilities } = await probeWith(home, nax).run();
    expect(capabilities.agentsRun).toBe(true);
    expect(nax.calls.some((call) => call.args.join(' ') === 'agents run --help')).toBe(true);
  });

  test.each([
    ['exit 1', { ...TASK_FILE_HELP, code: 1 }],
    ['a timed-out help', { ...TASK_FILE_HELP, timedOut: true }],
    ['help output without --task-file', { code: 0, stdout: 'Usage: nax agents run [--model <alias>]', stderr: '', timedOut: false }],
    ['a failed spawn', { code: 126, stdout: '', stderr: 'nax: cannot start (EACCES)', timedOut: false, spawnError: 'NAX_SPAWN_FAILED' }],
  ] as const)('AC-2: omits agentsRun for %s', async (_label, agentsRun) => {
    const home = await naxHome([]);
    const nax = new FakeNaxCli({ agentsRun });
    const { capabilities } = await probeWith(home, nax).run();
    expect('agentsRun' in capabilities).toBe(false);
    // The probe asked, and answered no: the key is absent because of nax's answer, not because nothing was checked.
    expect(nax.calls.filter((call) => call.args.join(' ') === 'agents run --help')).toHaveLength(1);
  });

  test('the fake nax answers an unknown command by default, so a probe without the fixture reports nothing', async () => {
    const home = await naxHome([]);
    const nax = new FakeNaxCli();
    const help = await nax.run(['agents', 'run', '--help'], { cwd: home });
    expect(JSON.parse(help.stdout)).toMatchObject({ error: { code: 'UNKNOWN_COMMAND' } });
    expect('agentsRun' in (await probeWith(home, nax).run()).capabilities).toBe(false);
  });
});

describe('listProfileNames (D98, D112)', () => {
  test('json files only, koda job overlays excluded, sorted by code unit', async () => {
    const home = await naxHome(['beta', 'Alpha', 'koda-job-cabc', 'alpha2']);   // distinct letters: macOS file names are case-insensitive
    await writeFile(join(home, 'profiles', 'notes.txt'), 'x');
    await mkdir(join(home, 'profiles', 'dir.json'));
    expect(await listProfileNames(home)).toEqual({ names: ['Alpha', 'alpha2', 'beta'], warning: null });
  });
  test('a profiles path that is not a directory is simply no profiles', async () => {
    const home = await tmp.make('notadir');
    await writeFile(join(home, 'profiles'), 'not a directory');
    expect(await listProfileNames(home)).toEqual({ names: [], warning: null });
    expect(await listProfileNames(join(home, 'nowhere'))).toEqual({ names: [], warning: null });
  });
  test.skipIf(process.getuid?.() === 0)('D112: a profiles directory this runner cannot read is a warning, not "no profiles"', async () => {
    const home = await naxHome(['fast']);
    const dir = join(home, 'profiles');
    await chmod(dir, 0o000);
    try {
      expect(await listProfileNames(home)).toEqual({ names: [], warning: expect.stringContaining('cannot read') });
    } finally {
      await chmod(dir, 0o755);   // the temp dir must stay removable
    }
  });
});

describe('NaxCapabilityProbe (design §3.2, D98-D101)', () => {
  test('US-004 AC-9/10: FakeNaxCli defaults remain non-K0 independent of overlays', async () => {
    const nax = new FakeNaxCli();
    expect((await nax.run(['--version'], { cwd: '/tmp', env: { NAX_FORGE_TOKEN: 'probe' } })).code).toBe(0);
    const help = await nax.run(['bot', 'review', '--help'], { cwd: '/tmp' });
    expect(JSON.parse(help.stdout)).toMatchObject({ error: { code: 'UNKNOWN_COMMAND' } });
  });
  test('US-004: advertises K0 only when bot review exists and rejects ambient token env', async () => {
    const home = await naxHome([]);
    const unsupported = { code: 1, stdout: '', stderr: 'NAX_FORGE_TOKEN is not supported', timedOut: false };
    const nax = new FakeNaxCli({ botReview: { code: 0, stdout: '--decisions <path>  Caller decisions file', stderr: '', timedOut: false }, k0Version: unsupported });
    const { capabilities } = await probeWith(home, nax).run();
    expect(capabilities.botReview).toBe(true);
    expect(nax.calls.find((call) => call.args[0] === '--version' && call.env?.['NAX_FORGE_TOKEN'] === 'probe')).toBeDefined();
  });

  test('US-006 AC-1: reports botFix only when full review and no-rereview fix are supported', async () => {
    const home = await naxHome([]);
    const nax = new FakeNaxCli({ botReview: { code: 0, stdout: '--decisions --full', stderr: '', timedOut: false }, botFix: { code: 0, stdout: '--no-rereview', stderr: '', timedOut: false }, k0Version: { code: 1, stdout: '', stderr: 'NAX_FORGE_TOKEN is not supported', timedOut: false } });
    const { capabilities } = await probeWith(home, nax).run();
    expect(capabilities).toMatchObject({ botReview: true, botFix: true });
  });

  test('US-006 AC-2/3: omits botFix unless fix help succeeds and lists no-rereview', async () => {
    const home = await naxHome([]);
    for (const botFix of [{ code: 0, stdout: 'usage fix', stderr: '', timedOut: false }, { code: 1, stdout: '--no-rereview', stderr: '', timedOut: false }]) {
      const nax = new FakeNaxCli({ botReview: { code: 0, stdout: '--decisions --full', stderr: '', timedOut: false }, botFix, k0Version: { code: 1, stdout: '', stderr: 'NAX_FORGE_TOKEN is not supported', timedOut: false } });
      expect('botFix' in (await probeWith(home, nax).run()).capabilities).toBe(false);
    }
  });

  test('US-006 AC-4/5: requires --full and does not probe fix when review support fails', async () => {
    const home = await naxHome([]);
    const common = { code: 1, stdout: '', stderr: 'NAX_FORGE_TOKEN is not supported', timedOut: false };
    const lacksFull = new FakeNaxCli({ botReview: { code: 0, stdout: '--decisions', stderr: '', timedOut: false }, k0Version: common });
    expect((await probeWith(home, lacksFull).run()).capabilities).toMatchObject({ botReview: true });
    expect('botFix' in (await probeWith(home, lacksFull).run()).capabilities).toBe(false);
    const failed = new FakeNaxCli({ botReview: { code: 1, stdout: '--decisions --full', stderr: '', timedOut: false }, k0Version: common });
    await probeWith(home, failed).run();
    expect(failed.calls.some((c) => c.args.join(' ') === 'bot fix --help')).toBe(false);
  });

  test('US-005 AC-3: advertises botReview only with decisions help and the ambient-token safety check', async () => {
    const home = await naxHome([]);
    const unsupported = { code: 1, stdout: '', stderr: 'NAX_FORGE_TOKEN is not supported', timedOut: false };
    const nax = new FakeNaxCli({ botReview: { code: 0, stdout: 'usage --decisions <path>', stderr: '', timedOut: false }, k0Version: unsupported });
    const { capabilities } = await probeWith(home, nax).run();
    expect(capabilities.botReview).toBe(true);
    expect(nax.calls).toContainEqual(expect.objectContaining({ args: ['--version'], env: { NAX_FORGE_TOKEN: 'probe' } }));
  });

  test('US-005 AC-4: omits botReview when review help lacks decisions despite the safety check', async () => {
    const home = await naxHome([]);
    const unsupported = { code: 1, stdout: '', stderr: 'NAX_FORGE_TOKEN is not supported', timedOut: false };
    const nax = new FakeNaxCli({ botReview: { code: 0, stdout: 'usage: nax bot review <pr>', stderr: '', timedOut: false }, k0Version: unsupported });
    const { capabilities } = await probeWith(home, nax).run();
    expect('botReview' in capabilities).toBe(false);
  });

  test('US-004: omits K0 when version accepts the probe token or bot review is unavailable', async () => {
    const home = await naxHome([]);
    const accepted = await probeWith(home, new FakeNaxCli({ k0Version: { code: 0, stdout: '0.83.1', stderr: '', timedOut: false }, botReview: { code: 0, stdout: '', stderr: '', timedOut: false } })).run();
    expect('botReview' in accepted.capabilities).toBe(false);
    const unavailable = await probeWith(home, new FakeNaxCli({ botReview: { code: 1, stdout: '', stderr: '', timedOut: false }, k0Version: { code: 1, stdout: '', stderr: 'NAX_FORGE_TOKEN is not supported', timedOut: false } })).run();
    expect('botReview' in unavailable.capabilities).toBe(false);
  });

  test('US-006 AC-11: the capability report advertises thread mode execution', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect(capabilities.threadModes).toBe(true);
  });

  test('the report advertises jobVariables', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect(capabilities.jobVariables).toBe(true);
  });

  test('the report advertises threadVariables', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect(capabilities.threadVariables).toBe(true);
  });

  test('US-007 AC-4: the report advertises workspaceThreads', async () => {
    const home = await naxHome(['fast']);
    const { capabilities } = await probeWith(home, new FakeNaxCli({ config: { fast: NATIVE } })).run();
    expect(capabilities.workspaceThreads).toBe(true);
  });

  test('US-011 AC-13: the report advertises threadWorktrees', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect(capabilities.threadWorktrees).toBe(true);
  });

  test('US-008 AC-15: the report advertises worktreeCleanup beside every capability it already reported', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect(capabilities.worktreeCleanup).toBe(true);
    expect(capabilities).toMatchObject({
      configJobs: true, threadWrite: true, threadModes: true, projectThreads: true, workspaceThreads: true,
      threadWorktrees: true, kodaTools: true, projectCode: true, threadWeb: true, threadImages: true,
      threadMcp: true, threadMcpComposer: true, threadMcpOAuth: true, threadPublishPr: true, threadMocks: true, threadSteer: true,
      threadSpecVersions: true, approvals: { relay: true },
    });
  });

  test('US-002 AC-9: includes a machine profile description after successful resolution', async () => {
    const home = await naxHome(['native']);
    await writeFile(join(home, 'profiles', 'native.json'), JSON.stringify({ description: 'Native Opus' }));
    const { capabilities } = await probeWith(home, new FakeNaxCli({ config: { native: NATIVE } })).run();
    expect(capabilities.profiles.native?.description).toBe('Native Opus');
  });

  test('US-002 AC-10: omits the description key when the profile has none', async () => {
    const home = await naxHome(['native']);
    const { capabilities } = await probeWith(home, new FakeNaxCli({ config: { native: NATIVE } })).run();
    expect(capabilities.profiles.native).toEqual({ protocol: 'native', providers: [], sandbox: false });
  });

  test('US-002 AC-11: does not include descriptions for profiles nax cannot resolve', async () => {
    const home = await naxHome(['broken']);
    await writeFile(join(home, 'profiles', 'broken.json'), JSON.stringify({ description: 'Do not report' }));
    const { capabilities } = await probeWith(home, new FakeNaxCli({ config: { broken: naxError('PROFILE_INVALID') } })).run();
    expect(capabilities.profiles).not.toHaveProperty('broken');
  });

  /** Branch review B2: the report the API stores must never carry a NUL (its jsonb column refuses one). */
  test('B2: normalizes a NUL in a profile description before it reaches the report', async () => {
    const home = await naxHome(['native']);
    await writeFile(join(home, 'profiles', 'native.json'), '{"description":"ok\\u0000bad"}');
    const { capabilities } = await probeWith(home, new FakeNaxCli({ config: { native: NATIVE } })).run();
    expect(capabilities.profiles.native?.description).toBe('ok bad');
  });

  test("reports nax's answers: version, ProfileNeeds per profile, needed credentials first, sandbox, protocols and tools", async () => {
    const home = await naxHome(['native-ds', 'cross-agent', 'koda-job-cabc']);
    const nax = new FakeNaxCli({
      version: '0.83.1',
      config: {
        'native-ds': { transport: 'native', providers: ['openrouter', 'minimax'], sandbox: true },
        'cross-agent': { transport: 'acp', providers: [], sandbox: false },
      },
      auth: [
        { providerId: 'anthropic', stored: { kind: 'api-key', expired: false }, ambient: false, available: true },
        { providerId: 'openrouter', stored: { kind: 'api-key', expired: false }, ambient: false, available: true },
      ],
    });
    const { run, removed, empty } = probeWith(home, nax, ['git', 'gh', 'acpx']);
    const { capabilities, warnings } = await run();
    expect(capabilities).toEqual({
      nax: { version: '0.83.1', protocols: ['native', 'acp'] },
      sandbox: { available: true, probedAt: '2026-10-01T00:00:00.000Z' },
      profiles: {
        'cross-agent': { protocol: 'acp', providers: [], sandbox: false },
        'native-ds': { protocol: 'native', providers: ['minimax', 'openrouter'], sandbox: true },
      },
      credentials: [
        { providerId: 'minimax', available: false, stored: null, ambient: false },
        { providerId: 'openrouter', available: true, stored: { kind: 'api-key', expired: false }, ambient: false },
        { providerId: 'anthropic', available: true, stored: { kind: 'api-key', expired: false }, ambient: false },
      ],
      threadBackends: { native: [], acp: [] },
      tools: { git: true, gh: true, glab: false },
      executors: ['host'],
      configJobs: true,
      jobVariables: true,
      threadVariables: true,
      threadWrite: true,
      threadModes: true,
      projectThreads: true,
      workspaceThreads: true,
      threadWorktrees: true,
      worktreeCleanup: true,
      kodaTools: true,
      projectCode: true,
      threadWeb: true,
      threadImages: true,
      threadMcp: true,
      threadMcpComposer: true,
      threadMcpOAuth: true,
      threadPublishPr: true,
      threadMocks: true,
      threadSteer: true,
      threadSpecVersions: true,
      approvals: { relay: true },
    });
    expect(warnings).toEqual([]);
    const configCalls = nax.calls.filter((c) => c.args[0] === 'config');
    expect(configCalls.filter((c) => c.args.includes('--profile')).map((c) => c.args)).toEqual([
      ['config', '-d', empty, '--profile', 'cross-agent', '--json'],
      ['config', '-d', empty, '--profile', 'native-ds', '--json'],
    ]);
    expect(configCalls.filter((c) => !c.args.includes('--profile')).map((c) => c.args)).toEqual([['config', '-d', empty, '--json']]);
    expect(nax.calls.every((c) => c.cwd === empty)).toBe(true);
    expect(nax.calls.find((c) => c.args[0] === 'auth')?.args).toEqual(['auth', 'list', '--json', 'minimax', 'openrouter']);
    expect(removed).toEqual([empty]);
  });

  test('Review focus 1: 68 valid profiles report the first 64 by name; a bad name and a failing profile are skipped with warnings', async () => {
    const names = Array.from({ length: 67 }, (_, i) => `p${String(i).padStart(2, '0')}`);
    const home = await naxHome([...names, 'bad name', 'otel']);
    const config = Object.fromEntries(names.map((name) => [name, NATIVE]));
    const nax = new FakeNaxCli({ config: { ...config, otel: naxError('PROFILE_ENV_VAR_UNRESOLVED') } });
    const { capabilities, warnings } = await probeWith(home, nax).run();
    // sorted: otel, p00 ... p66; the first 64 are otel and p00-p62; otel fails
    expect(Object.keys(capabilities.profiles)).toHaveLength(63);
    expect(capabilities.profiles['p62']).toEqual({ protocol: 'native', providers: [], sandbox: false });
    expect(capabilities.profiles['p63']).toBeUndefined();
    expect(capabilities.profiles['otel']).toBeUndefined();
    expect(warnings).toEqual([
      'skipped 1 profile file(s) whose names koda cannot carry: "bad name"',
      'reported the first 64 of 68 profiles by name',
      'profile otel skipped: PROFILE_ENV_VAR_UNRESOLVED',
    ]);
    expect(nax.calls.filter((c) => c.args[0] === 'config' && c.args.includes('--profile'))).toHaveLength(64);
  });

  test('a profile needing more than 16 providers, or with a document of another shape, is skipped', async () => {
    const home = await naxHome(['many', 'odd', 'ok']);
    const nax = new FakeNaxCli({
      config: {
        many: { transport: 'native', providers: Array.from({ length: 17 }, (_, i) => `p${i}`), sandbox: false },
        odd: { code: 0, stdout: '{"requirements":{"transport":"hybrid"}}', stderr: '', timedOut: false },
        ok: NATIVE,
      },
    });
    const { capabilities, warnings } = await probeWith(home, nax).run();
    expect(Object.keys(capabilities.profiles)).toEqual(['ok']);
    expect(warnings).toEqual(['profile many skipped: TOO_MANY_PROVIDERS', 'profile odd skipped: NAX_OUTPUT_UNPARSEABLE']);
  });

  test('D99: a failed auth listing reports every needed provider unavailable (never missing) and warns', async () => {
    const home = await naxHome(['fast']);
    const nax = new FakeNaxCli({ config: { fast: { transport: 'native', providers: ['deepseek'], sandbox: false } }, auth: naxError('CREDENTIAL_FILE_UNREADABLE') });
    const { capabilities, warnings } = await probeWith(home, nax).run();
    expect(capabilities.credentials).toEqual([{ providerId: 'deepseek', available: false, stored: null, ambient: false }]);
    expect(warnings).toEqual(['nax auth list failed (CREDENTIAL_FILE_UNREADABLE); needed providers reported unavailable']);
  });

  test('D100, Review focus 2: an unavailable sandbox carries its reason; a timed-out probe is a failure, and the probe still completes', async () => {
    const home = await naxHome([]);
    const reason = 'sandbox could not run a command: bwrap: No permissions to create new namespace';
    const unavailable = await probeWith(home, new FakeNaxCli({ sandbox: { backend: 'srt', platform: 'linux', available: false, reason } })).run();
    expect(unavailable.capabilities.sandbox).toEqual({ available: false, error: reason, probedAt: '2026-10-01T00:00:00.000Z' });
    const timedOut = await probeWith(home, new FakeNaxCli({ sandbox: TIMED_OUT })).run();
    expect(timedOut.capabilities.sandbox).toEqual({ available: false, error: 'nax sandbox probe failed: NAX_TIMEOUT', probedAt: '2026-10-01T00:00:00.000Z' });
    expect(timedOut.capabilities.nax.version).toBe('0.83.1');
  });

  test('no profiles: an empty profile map, and the auth listing asks for no provider', async () => {
    const home = await tmp.make('bare');
    const nax = new FakeNaxCli();
    const { capabilities } = await probeWith(home, nax).run();
    expect(capabilities.profiles).toEqual({});
    expect(nax.calls.find((c) => c.args[0] === 'auth')?.args).toEqual(['auth', 'list', '--json']);
  });

  test('D97: an older nax rejects with NaxUnavailableError, and the empty dir is still removed', async () => {
    const home = await naxHome(['fast']);
    const { run, removed, empty } = probeWith(home, new FakeNaxCli({ version: '0.83.0' }));
    await expect(run()).rejects.toBeInstanceOf(NaxUnavailableError);
    expect(removed).toEqual([empty]);
  });
  test.skipIf(process.getuid?.() === 0)('D112: an unreadable profiles directory warns and reports no profiles, rather than answering silently', async () => {
    const home = await naxHome(['fast']);
    const dir = join(home, 'profiles');
    await chmod(dir, 0o000);
    try {
      const { capabilities, warnings } = await probeWith(home, new FakeNaxCli()).run();
      expect(capabilities.profiles).toEqual({});
      expect(warnings).toEqual([expect.stringContaining('cannot read')]);
    } finally {
      await chmod(dir, 0o755);   // the temp dir must stay removable
    }
  });
  test('D113: the report never exceeds the server\'s 64 KiB cap; the least load-bearing entries are dropped, with a warning', async () => {
    const names = Array.from({ length: 64 }, (_, i) => `p${String(i).padStart(2, '0')}`);
    const config = Object.fromEntries(names.map((name, i) => [name, {
      transport: 'native' as const, providers: Array.from({ length: 16 }, (_, j) => `${'x'.repeat(50)}${i}-${j}`), sandbox: true,
    }]));
    const { capabilities, warnings } = await probeWith(await naxHome(names), new FakeNaxCli({ config })).run();
    expect(Buffer.byteLength(JSON.stringify(capabilities), 'utf8')).toBeLessThanOrEqual(65_536);
    expect(warnings.some((warning) => warning.includes('65536'))).toBe(true);
    // The kept profiles stay a prefix of the sorted names, so the report does not flicker between probes.
    const kept = Object.keys(capabilities.profiles);
    expect(kept.length).toBeLessThan(64);
    expect(names.slice(0, kept.length)).toEqual(kept);
  });
});

describe('NaxCapabilityProbe ACP agents (thread-agents-modes US-002)', () => {
  const OFFERS = [
    { agent: 'claude' as const, launchable: true, loggedIn: true, models: ['claude-sonnet-4-5'], efforts: ['high'] },
    { agent: 'codex' as const, launchable: true, loggedIn: false, models: [], efforts: [] },
  ];

  test('AC-10: an injected probe reports its logged-in agents in acp and keeps every offer', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], async () => OFFERS).run();
    expect(capabilities.threadBackends).toEqual({ native: [], acp: ['claude'], acpOffers: OFFERS });
  });

  test('AC-10: an agent that is not launchable is never in acp, however logged in it claims to be', async () => {
    const home = await naxHome([]);
    const offers = [
      { agent: 'cursor' as const, launchable: false, loggedIn: true, models: [], efforts: [] },
      { agent: 'codex' as const, launchable: true, loggedIn: null, models: [], efforts: [] },
    ];
    const { capabilities } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], async () => offers).run();
    expect(capabilities.threadBackends?.acp).toEqual([]);
    expect(capabilities.threadBackends?.acpOffers).toEqual(offers);
  });

  test('AC-11: without an injected probe acp stays empty and no acpOffers key is reported', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect(capabilities.threadBackends).toEqual({ native: [], acp: [] });
    expect('acpOffers' in (capabilities.threadBackends ?? {})).toBe(false);
  });

  test('AC-12: a probe that throws reports no ACP agents, no acpOffers and a warning', async () => {
    const home = await naxHome([]);
    const failing: AcpAgentProbe = async () => {
      throw new Error('the agent probe exploded');
    };
    const { capabilities, warnings } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], failing).run();
    expect(capabilities.threadBackends).toEqual({ native: [], acp: [] });
    expect('acpOffers' in (capabilities.threadBackends ?? {})).toBe(false);
    expect(warnings).toEqual(['ACP agent probe failed (the agent probe exploded); no ACP agents reported']);
  });

  test('the probe and the nax scans overlap, so a slow agent does not serialise the report', async () => {
    const home = await naxHome([]);
    const nax = new FakeNaxCli();
    let probedWhileNaxRan = false;
    const { capabilities } = await probeWith(home, nax, ['git', 'gh'], async () => {
      probedWhileNaxRan = nax.calls.length > 0;
      return OFFERS;
    }).run();
    expect(probedWhileNaxRan).toBe(true);
    expect(capabilities.threadBackends?.acp).toEqual(['claude']);
  });
});

describe('NaxCapabilityProbe ACP probe warnings (US-004)', () => {
  const T1 = '2026-11-22T02:00:00.000Z';
  const KEPT = { agent: 'codex' as const, launchable: true, loggedIn: true, models: [], efforts: [], checkedAt: T1 };
  const KEPT_FAILED = { ...KEPT, lastError: { code: 'timeout' as const, at: T1 } };

  test('AC-11: a kept offer stays in threadBackends.acp', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], async () => [KEPT_FAILED]).run();
    expect(capabilities.threadBackends?.acp).toContain('codex');
  });

  test('AC-12: a kept offer warns with the code and the time the agent was confirmed', async () => {
    const home = await naxHome([]);
    const { warnings } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], async () => [KEPT_FAILED]).run();
    expect(warnings).toContain('ACP agent codex probe failed (timeout); reporting the offer confirmed at 2026-11-22T02:00:00.000Z');
  });

  test('AC-13: an offer that was not kept warns that the agent is not ready, with the probe code only', async () => {
    const home = await naxHome([]);
    const cursor = {
      agent: 'cursor' as const, launchable: true, loggedIn: null, models: [], efforts: [], checkedAt: T1,
      lastError: { code: 'unavailable' as const, at: T1 },
    };
    const { warnings, capabilities } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], async () => [cursor]).run();
    expect(warnings).toContain('ACP agent cursor is not ready: probe unavailable');
    expect(capabilities.threadBackends?.acp).toEqual([]);
  });

  test('a confirmed offer without a lastError adds no warning', async () => {
    const home = await naxHome([]);
    const { warnings } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], async () => [KEPT]).run();
    expect(warnings).toEqual([]);
  });
});

describe('NaxCapabilityProbe interaction checks (#207 spec §3.2)', () => {
  test('a failing base config is reported as capabilities.interaction and warned once, with the message', async () => {
    const home = await naxHome(['fast']);
    const nax = new FakeNaxCli({ config: { default: { ...NATIVE, interaction: TG_FAILED }, fast: NATIVE } });
    const { capabilities, warnings } = await probeWith(home, nax).run();
    expect(capabilities.interaction).toEqual({ ok: false, plugin: 'telegram', code: 'TELEGRAM_NOT_CONFIGURED' });
    expect(capabilities.profiles['fast']).toEqual({ protocol: 'native', providers: [], sandbox: false });
    expect(warnings).toEqual(['interaction telegram failed for the base config: TELEGRAM_NOT_CONFIGURED (Telegram plugin requires botToken and chatId)']);
  });

  test('a failing profile stays in the report, marked, with a warning; an ok profile carries ok', async () => {
    const home = await naxHome(['broken', 'fine']);
    const nax = new FakeNaxCli({
      config: {
        default: { ...NATIVE, interaction: { plugin: null, status: 'skipped' } },
        broken: { ...NATIVE, interaction: { plugin: 'webhook', status: 'failed', code: 'WEBHOOK_URL_MISSING' } },
        fine: { ...NATIVE, interaction: { plugin: 'telegram', status: 'ok' } },
      },
    });
    const { capabilities, warnings } = await probeWith(home, nax).run();
    expect(capabilities.interaction).toEqual({ ok: true, plugin: null });
    expect(capabilities.profiles).toEqual({
      broken: { protocol: 'native', providers: [], sandbox: false, interaction: { ok: false, plugin: 'webhook', code: 'WEBHOOK_URL_MISSING' } },
      fine: { protocol: 'native', providers: [], sandbox: false, interaction: { ok: true, plugin: 'telegram' } },
    });
    expect(warnings).toEqual(['interaction webhook failed for profile broken: WEBHOOK_URL_MISSING']);
  });

  test('an older nax (no interaction field) reports nothing and warns nothing', async () => {
    const home = await naxHome(['fast']);
    const { capabilities, warnings } = await probeWith(home, new FakeNaxCli({ config: { fast: NATIVE } })).run();
    expect('interaction' in capabilities).toBe(false);
    expect('interaction' in (capabilities.profiles['fast'] ?? {})).toBe(false);
    expect(warnings).toEqual([]);
  });

  test('a base config nax cannot resolve leaves the field absent and warns', async () => {
    const home = await naxHome([]);
    const { capabilities, warnings } = await probeWith(home, new FakeNaxCli({ config: { default: naxError('CONFIG_INVALID') } })).run();
    expect('interaction' in capabilities).toBe(false);
    expect(warnings).toEqual(['base config resolve failed (CONFIG_INVALID)']);
  });

  test('the nax message is sanitized before it reaches a warning', async () => {
    const home = await naxHome([]);
    const leaky = { ...TG_FAILED, message: 'bad token=abc123secret' };
    const { warnings } = await probeWith(home, new FakeNaxCli({ config: { default: { ...NATIVE, interaction: leaky } } })).run();
    expect(warnings).toEqual(['interaction telegram failed for the base config: TELEGRAM_NOT_CONFIGURED (bad token=[redacted])']);
  });
});

describe('NaxCapabilityProbe provider vault (C10 US-010)', () => {
  test('AC-8: a vaultHelper resolving true reports providerVault: true', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], undefined, async () => true).run();
    expect(capabilities.providerVault).toBe(true);
  });

  test('AC-8: a vaultHelper resolving false reports no providerVault at all', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], undefined, async () => false).run();
    expect('providerVault' in capabilities).toBe(false);
  });

  test('AC-9: with no vaultHelper providerVault is omitted', async () => {
    const home = await naxHome([]);
    const { capabilities } = await probeWith(home, new FakeNaxCli()).run();
    expect('providerVault' in capabilities).toBe(false);
  });

  test('AC-10: removing providerVault from a vaultHelper report yields exactly the report probed without one', async () => {
    const home = await naxHome(['fast']);
    const nax = new FakeNaxCli({ version: '0.83.1', config: { fast: { transport: 'native', providers: ['openrouter'], sandbox: true } } });
    const withHelper = await probeWith(home, nax, ['git', 'gh'], undefined, async () => true).run();
    const { providerVault, ...rest } = withHelper.capabilities;
    expect(providerVault).toBe(true);
    const without = await probeWith(home, nax).run();
    expect(rest).toEqual(without.capabilities);
    expect(withHelper.warnings).toEqual(without.warnings);
    // The one difference is the flag: every other field is still the one this machine reports.
    expect(rest).toEqual({
      nax: { version: '0.83.1', protocols: ['native'] },
      sandbox: { available: true, probedAt: '2026-10-01T00:00:00.000Z' },
      profiles: { fast: { protocol: 'native', providers: ['openrouter'], sandbox: true } },
      credentials: [{ providerId: 'openrouter', available: false, stored: null, ambient: false }],
      threadBackends: { native: [], acp: [] },
      tools: { git: true, gh: true, glab: false },
      executors: ['host'],
      configJobs: true,
      jobVariables: true,
      threadVariables: true,
      threadWrite: true,
      threadModes: true,
      projectThreads: true,
      workspaceThreads: true,
      threadWorktrees: true,
      worktreeCleanup: true,
      kodaTools: true,
      projectCode: true,
      threadWeb: true,
      threadImages: true,
      threadMcp: true,
      threadMcpComposer: true,
      threadMcpOAuth: true,
      threadPublishPr: true,
      threadMocks: true,
      threadSteer: true,
      threadSpecVersions: true,
      approvals: { relay: true },
    });
  });

  test('AC-10 regression: the flag\'s bytes are reserved in the byte budget, so enabling it never sheds another capability', async () => {
    const FLAG_BYTES = Buffer.byteLength(JSON.stringify({ providerVault: true }), 'utf8') - 1;   // the property plus its comma
    const NAMES = Array.from({ length: 64 }, (_, i) => `p${String(i).padStart(2, '0')}`);
    const PER_PROFILE = 16;
    // The first 64 needed providers are also the 64 credentials the report lists; padding those would grow both
    // halves of the report, so the padding goes into profiles 4-63 only, one report byte per padding byte.
    const PAD_START = 4 * PER_PROFILE;
    const PAD_SLOTS = NAMES.length * PER_PROFILE - PAD_START;
    const config = (padding: number): Record<string, FakeRequirements> => {
      const each = Math.floor(padding / PAD_SLOTS);
      const extra = padding % PAD_SLOTS;
      return Object.fromEntries(NAMES.map((name, i) => [name, {
        transport: 'native' as const, sandbox: true,
        providers: Array.from({ length: PER_PROFILE }, (_, j) => {
          const slot = i * PER_PROFILE + j;
          const grow = slot < PAD_START ? 0 : each + (slot - PAD_START < extra ? 1 : 0);
          return `${name}-${j}-${'x'.repeat(40 + grow)}`;
        }),
      }]));
    };
    const report = async (padding: number, vaultHelper?: () => Promise<boolean>) =>
      (await probeWith(await naxHome(NAMES), new FakeNaxCli({ config: config(padding) }), ['git', 'gh'], undefined, vaultHelper).run()).capabilities;

    // Land the untrimmed report six bytes under the cap without the flag, so the flag alone is what pushes it over.
    const base = await report(0);
    const padding = MAX_REPORT_BYTES - 6 - Buffer.byteLength(JSON.stringify(base), 'utf8');
    const without = await report(padding);
    const withFlag = await report(padding, async () => true);

    expect(padding).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(without), 'utf8')).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(Buffer.byteLength(JSON.stringify(withFlag), 'utf8')).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(FLAG_BYTES).toBeGreaterThan(0);
    // Both are trimmed (the reserved flag's bytes are what make the fixture over the cap) and neither trims more.
    expect(Object.keys(without.profiles).length).toBe(NAMES.length - 1);
    expect(Object.keys(withFlag.profiles)).toEqual(Object.keys(without.profiles));
    const { providerVault, ...rest } = withFlag;
    expect(providerVault).toBe(true);
    expect(rest).toEqual(without);
  });

  test('a vaultHelper that throws claims nothing and says why, rather than reporting "vault off"', async () => {
    const home = await naxHome([]);
    const { capabilities, warnings } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], undefined, async () => {
      throw new Error('config.json is not valid JSON');
    }).run();
    expect('providerVault' in capabilities).toBe(false);
    expect(warnings).toEqual(['vault helper check failed (config.json is not valid JSON); provider keys are reported as not served']);
  });
});

describe('NaxCapabilityProbe thread models with the provider vault (US-011 F2)', () => {
  /** A nax home that configures one native tier, and a machine whose nax has no credential for its provider. */
  async function vaultHome() {
    const home = await naxHome([]);
    await writeFile(join(home, 'config.json'), JSON.stringify({ models: { native: { balanced: 'openrouter/qwen3' } } }));
    return { home, nax: new FakeNaxCli({ auth: [{ providerId: 'openrouter', available: false }] }) };
  }

  test('F2: a vault-enabled runner advertises a configured model whose provider has no machine-local credential', async () => {
    const { home, nax } = await vaultHome();
    const { capabilities } = await probeWith(home, nax, ['git', 'gh'], undefined, async () => true).run();
    expect(capabilities.providerVault).toBe(true);
    expect(capabilities.threadBackends?.native).toEqual(['openrouter/qwen3']);
  });

  test('F2: without the vault an advertised native model still needs a machine-local credential', async () => {
    const { home, nax } = await vaultHome();
    const { capabilities } = await probeWith(home, nax).run();
    expect('providerVault' in capabilities).toBe(false);
    expect(capabilities.threadBackends?.native).toEqual([]);
  });
});

describe('NaxCapabilityProbe threadAcpModelEfforts (cursor-reasoning-efforts US-006)', () => {
  const T1 = '2026-11-22T02:00:00.000Z';
  /** The three gpt-5.5 reasoning ids the story quotes. */
  const REASONING_IDS = [
    'gpt-5.5[context=272k,reasoning=low]',
    'gpt-5.5[context=272k,reasoning=medium]',
    'gpt-5.5[context=272k,reasoning=high]',
  ];
  const CURSOR_EFFORTS = { cursor: { 'gpt-5.5': ['low', 'medium', 'high'] } };
  const CONFIRMED_CURSOR: ThreadAcpOffer = { agent: 'cursor', launchable: true, loggedIn: true, models: ['gpt-5.5'], efforts: [], checkedAt: T1 };

  /** A store holding the Cursor table the probe builds from `ids`. */
  function storeWithCursor(ids: readonly string[] = REASONING_IDS): AcpModelVariantStore {
    const store = createAcpModelVariantStore();
    store.set('cursor', cursorModelVariants(ids));
    return store;
  }

  /** A fake Cursor probe session: `capabilities` is what the probe reads, and the session closes at once. */
  function openedCursor(capabilities: Record<string, unknown>): OpenedBackend {
    const handle = { id: 'probe-session', agentName: 'cursor' };
    return {
      info: { kind: 'acp:cursor', capabilities },
      adapter: {
        openSession: async () => handle,
        sendTurn: async () => { throw new Error('the probe never sends a turn'); },
        closeSession: async () => undefined,
      },
      handle,
      turnOpts: () => ({ interactionHandler: { onInteraction: async () => null } }),
      close: async () => undefined,
    };
  }

  /**
   * The real ACP probe over a fake Cursor session: only Cursor is launchable, so the offer list is Cursor's alone, and
   * a store is wired exactly as `runCommand` wires it. No installed agent is touched.
   */
  function cursorProbe(store: AcpModelVariantStore, open: () => Promise<OpenedBackend>): AcpAgentProbe {
    const deps: AcpProbeDeps = {
      launchCandidate: (agent): LaunchCandidateKind | undefined => (agent === 'cursor' ? 'local' : undefined),
      backend: (options: AcpBackendOptions): SessionBackend => ({
        kind: `acp:${typeof options.agent === 'string' ? options.agent : options.agent.name}`,
        open,
      }),
      makeWorkdir: async () => ({ dir: tmpdir(), remove: async () => undefined }),
      now: () => new Date(T1),
      variants: store,
    };
    return () => probeAcpAgents(deps);
  }

  test('AC-1: a confirmed Cursor offer reports the store\'s Cursor table as threadAcpModelEfforts', async () => {
    const home = await naxHome([]);
    const store = storeWithCursor();
    const { capabilities } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], async () => [CONFIRMED_CURSOR], undefined, undefined, store).run();
    expect(capabilities.threadAcpModelEfforts).toEqual(CURSOR_EFFORTS);
  });

  test('AC-2: a Cursor offer that is not confirmed (loggedIn null) reports no threadAcpModelEfforts key', async () => {
    const home = await naxHome([]);
    // The control: this store and probe do report the table while the offer is confirmed, so the absence below is
    // the unconfirmed offer's doing and not a report that never carries the key.
    const confirmed = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], async () => [CONFIRMED_CURSOR], undefined, undefined, storeWithCursor()).run();
    expect(confirmed.capabilities.threadAcpModelEfforts).toEqual(CURSOR_EFFORTS);

    const offer: ThreadAcpOffer = { ...CONFIRMED_CURSOR, loggedIn: null };
    const { capabilities } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], async () => [offer], undefined, undefined, storeWithCursor()).run();
    expect(capabilities.threadBackends?.acp).toEqual([]);
    expect('threadAcpModelEfforts' in capabilities).toBe(false);
  });

  test('AC-3: a probe with no store reports no threadAcpModelEfforts key, however confirmed the offer is', async () => {
    const home = await naxHome([]);
    // The control: the same confirmed offer with a store reports the table.
    const withStore = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], async () => [CONFIRMED_CURSOR], undefined, undefined, storeWithCursor()).run();
    expect(withStore.capabilities.threadAcpModelEfforts).toEqual(CURSOR_EFFORTS);

    const { capabilities } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], async () => [CONFIRMED_CURSOR]).run();
    expect(capabilities.threadBackends?.acp).toEqual(['cursor']);
    expect('threadAcpModelEfforts' in capabilities).toBe(false);
  });

  test('AC-11: a confirmed Cursor probe whose table has no multi-variant bare name reports no key', async () => {
    const home = await naxHome([]);
    // The control: the same fake Cursor session over the three reasoning ids does report a key.
    const multi = createAcpModelVariantStore();
    const multiProbe = cursorProbe(multi, async () => openedCursor({ offeredModels: REASONING_IDS, offeredEfforts: [] }));
    const control = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], multiProbe, undefined, undefined, multi).run();
    expect(control.capabilities.threadAcpModelEfforts).toEqual(CURSOR_EFFORTS);

    const store = createAcpModelVariantStore();
    const acpProbe = cursorProbe(store, async () => openedCursor({ offeredModels: ['composer-1[]'], offeredEfforts: [] }));
    const { capabilities } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], acpProbe, undefined, undefined, store).run();
    // The probe confirmed Cursor and its table reached the store: the key is absent because that table keys no model.
    expect(capabilities.threadBackends?.acp).toEqual(['cursor']);
    expect(store.efforts()).toEqual({});
    expect('threadAcpModelEfforts' in capabilities).toBe(false);
  });

  test('AC-14: a Cursor probe that reports not launchable or not logged in leaves no cursor entry', async () => {
    const home = await naxHome([]);
    // The control: the same store reports the table while the offer is confirmed.
    const control = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], async () => [CONFIRMED_CURSOR], undefined, undefined, storeWithCursor()).run();
    expect(control.capabilities.threadAcpModelEfforts).toEqual(CURSOR_EFFORTS);

    for (const offer of [
      { ...CONFIRMED_CURSOR, launchable: false },
      { ...CONFIRMED_CURSOR, loggedIn: false },
    ] satisfies ThreadAcpOffer[]) {
      const { capabilities } = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], async () => [offer], undefined, undefined, storeWithCursor()).run();
      expect('threadAcpModelEfforts' in capabilities).toBe(false);
    }
  });

  /**
   * A Cursor probe that succeeds once and then fails, over one store and inside the real offer memory: the store keeps
   * its table through the failure (US-005) and the memory keeps the confirmed offer for its 30-minute lifetime (US-004).
   * `at` is the memory's clock, advanced by the test to land either side of that lifetime.
   */
  function confirmedThenFailing(store: AcpModelVariantStore, at: () => Date): AcpAgentProbe {
    let opens = 0;
    const probe = cursorProbe(store, async () => {
      opens += 1;
      if (opens === 1) return openedCursor({ offeredModels: REASONING_IDS, offeredEfforts: [] });
      throw new Error('the cursor agent stopped answering');
    });
    return createAcpOfferMemory(probe, { now: at });
  }

  test('AC-12: a Cursor probe that errors after a successful one keeps the store\'s cursor map while the memory confirms the offer', async () => {
    const store = createAcpModelVariantStore();
    let at = Date.parse(T1);
    const acpProbe = confirmedThenFailing(store, () => new Date(at));
    const home = await naxHome([]);
    const first = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], acpProbe, undefined, undefined, store).run();
    expect(first.capabilities.threadAcpModelEfforts).toEqual(CURSOR_EFFORTS);

    at = Date.parse(T1) + 5 * 60_000;   // well inside the memory's 30 minutes
    const second = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], acpProbe, undefined, undefined, store).run();
    expect(store.efforts()).toEqual(CURSOR_EFFORTS);
    expect(second.capabilities.threadBackends?.acp).toEqual(['cursor']);
    expect(second.capabilities.threadAcpModelEfforts).toEqual(CURSOR_EFFORTS);
  });

  test('AC-13: past the memory\'s 30 minutes the report omits threadAcpModelEfforts though the store still holds the table', async () => {
    const store = createAcpModelVariantStore();
    let at = Date.parse(T1);
    const acpProbe = confirmedThenFailing(store, () => new Date(at));
    const home = await naxHome([]);
    const first = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], acpProbe, undefined, undefined, store).run();
    expect(first.capabilities.threadAcpModelEfforts).toEqual(CURSOR_EFFORTS);

    at = Date.parse(T1) + 1_800_001;   // one millisecond past ACP_LAST_GOOD_MAX_AGE_MS
    const second = await probeWith(home, new FakeNaxCli(), ['git', 'gh'], acpProbe, undefined, undefined, store).run();
    expect(store.efforts()).toEqual(CURSOR_EFFORTS);
    expect('threadAcpModelEfforts' in second.capabilities).toBe(false);
  });
});

describe('NaxCapabilityProbe missions', () => {
  const AGENTS_RUN = { code: 0, stdout: 'Usage: nax agents run --task-file <path>', stderr: '', timedOut: false };
  const GATES_RUN = { code: 0, stdout: 'Usage: nax gates run [options]\n  --json  Emit one machine-readable JSON document', stderr: '', timedOut: false };

  async function missions(answers: ConstructorParameters<typeof FakeNaxCli>[0], ready: boolean | 'as shipped' = true, listsProcesses = true) {
    const nax = new FakeNaxCli({ version: '0.96.26', agentsRun: AGENTS_RUN, gatesRun: GATES_RUN, ...answers });
    const { capabilities } = await new NaxCapabilityProbe({
      nax, naxHome: await naxHome([]), now: clock, toolWorks: async () => true, loadCatalog: async () => normaliseCatalog([]),
      ...(ready === 'as shipped' ? {} : { missionsReady: ready }),
      listsProcesses: async () => listsProcesses,
    }).probe();
    return { capabilities, nax };
  }

  test.each(['0.96.26', '0.96.27', '0.97.0', '1.0.0'])('reports missions on nax %s with agents run and gates run', async (version) => {
    expect((await missions({ version })).capabilities.missions).toBe(true);
  });

  test.each([
    ['an older nax', { version: '0.96.25' }],
    ['no agents run', { agentsRun: { ...AGENTS_RUN, code: 1 } }],
    ['no gates run', { gatesRun: { ...GATES_RUN, code: 1 } }],
    ['a timed-out gates help', { gatesRun: { ...GATES_RUN, timedOut: true } }],
    ['a gates help without --json', { gatesRun: { ...GATES_RUN, stdout: 'Usage: nax gates run' } }],
    ['a gates call that cannot spawn', { gatesRun: { ...GATES_RUN, code: 126, spawnError: 'NAX_SPAWN_FAILED' } }],
  ])('omits missions for %s', async (_label, answers) => {
    expect('missions' in (await missions(answers)).capabilities).toBe(false);
  });

  test('omits missions on a host whose processes cannot be listed: a phase could never end what it left', async () => {
    expect('missions' in (await missions({}, true, false)).capabilities).toBe(false);
  });

  test('asks gates run for its help only, which runs no gate', async () => {
    const { nax } = await missions({});
    expect(nax.calls.filter((call) => call.args[0] === 'gates').map((call) => call.args)).toEqual([['gates', 'run', '--help']]);
  });

  test('this runner can finish a phase, so it reports missions', async () => {
    expect((await missions({}, 'as shipped')).capabilities.missions).toBe(true);
  });
});

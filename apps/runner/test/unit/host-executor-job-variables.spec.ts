// apps/runner/test/unit/host-executor-job-variables.spec.ts
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssignPayload, MaskedVariable, RunnerCapabilities } from '@nathapp/fleet-protocol';
import { NaxJobRulesCheck } from '../../src/capabilities/job-rules-check';
import { CredentialBroker, type CredentialProvider } from '../../src/credentials/broker';
import { MaskedValueCache } from '../../src/credentials/masked-value-cache';
import { PROVIDER_CRED_SOCKET_ENV, requestSecret } from '../../src/credentials/provider-cred';
import { TokenCache } from '../../src/credentials/token-cache';
import type { JobVariablesAnswer } from '../../src/credentials/job-variable-cache';
import type { MaskedValueAnswer } from '../../src/credentials/masked-value-cache';
import type { NaxCli, NaxResult } from '../../src/nax/nax-cli';
import { createGit } from '../../src/executor/git';
import { HostExecutor } from '../../src/executor/host-executor';
import type { SpawnHandle } from '../../src/executor/job-executor';
import { jobProfilePath, readProfileMaskedNames } from '../../src/executor/job-profile';
import type { SpawnNaxOptions } from '../../src/executor/nax-process';
import { Journal } from '../../src/journal/journal';
import type { JobRow } from '../../src/journal/types';
import { createMemoryLogger } from '../../src/logger';
import { jobDirFor } from '../../src/paths/safe-segment';
import { isolateGit, makeOrigin } from '../helpers/git-fixture';
import { NO_APPROVALS } from '../helpers/no-approvals';
import { within } from '../helpers/deadline';
import { isNaxSandboxed } from '../helpers/test-environment';
import { waitFor } from '../helpers/wait';
import { json, naxError } from '../helpers/fake-nax-cli';
import { forgeTokensIn } from '../helpers/forge-tokens';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const SENTINEL = 'sentinel-job-variable-value';
const BOT = 'koda-fleet[bot]';
const HANDLE: SpawnHandle = { pid: 4242, pgid: 4242 };
const PRD = JSON.stringify({ branchName: 'feat/feat', userStories: [{ id: 'S-1' }] });
type Command = 'RUN' | 'PLAN' | 'REVIEW' | 'FIX' | 'AGENT';

const COMMAND_ASSIGN: Readonly<Record<Command, Partial<AssignPayload>>> = {
  RUN: {},
  PLAN: { planFrom: 'docs/spec.md' },
  REVIEW: { feature: 'review-pr-42', review: { prNumber: 42, botLogin: BOT } },
  FIX: { feature: 'review-pr-42', review: { prNumber: 42, botLogin: BOT, decisions: [{ id: 'm1', statement: 's' }] } },
  AGENT: { agent: { name: 'spec-reviewer', task: 'Review the spec' } },
};

const granted = (variables: Record<string, string> = { APP_SETTING: SENTINEL }): JobVariablesAnswer => ({ ok: true, variables });

/** A real checkout and job dir, a fake credential provider answering `answer`, and a nax start that only records. */
async function world(command: Command, answer: JobVariablesAnswer = granted()) {
  const base = await tmp.make('job-vars');
  const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'x', 'docs/spec.md': '# spec\n', '.nax/features/feat/prd.json': PRD } });
  const workspaceRoot = join(base, 'ws');
  const naxHome = join(base, 'naxhome');
  const assign: AssignPayload = {
    jobId: 'cjob1', command, repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
    ref: 'main', feature: 'feat', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
    gitIdentity: { name: BOT, email: 'bot@x' }, ...COMMAND_ASSIGN[command],
  };
  const row: JobRow = Journal.open(':memory:').insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: jobDirFor(workspaceRoot, assign.jobId) }).row;
  const calls: { readonly argv: readonly string[]; readonly options: SpawnNaxOptions }[] = [];
  const asked: { jobId: string; isCancelled: (() => boolean) | undefined }[] = [];
  const state = { answer };
  const credentials: CredentialProvider = {
    acquire: async () => ({ ok: true, credentials: { helper: null, binDir: null } }),
    release: async () => undefined,
    freshToken: async () => ({ ok: true, token: 'tok-x' }),
    forgeTokens: forgeTokensIn(join(await tmp.make('f'), 's')),
    serveProviderKeys: async (job) => join(job.jobDir, 'provider.sock'),
    releaseProviderKeys: async () => undefined,
    jobVariables: async (job, isCancelled) => { asked.push({ jobId: job.jobId, isCancelled }); return state.answer; },
  };
  const log = createMemoryLogger();
  const ex = new HostExecutor({ privatePaths: async () => [],
    config: { workspaceRoot, naxCommand: ['nax'], naxHome }, git: createGit(), log, nowMs: () => Date.now(), credentials,
    approvals: NO_APPROVALS, allowLocalCloneUrls: true,
    spawnNax: (argv, options) => { calls.push({ argv, options }); return HANDLE; },
  });
  expect((await ex.prepare(row)).ok).toBe(true);
  return { ex, row, naxHome, calls, asked, log, state };
}
type World = Awaited<ReturnType<typeof world>>;

/** A review step has run and posted: the fix step needs the plan cost ledger to have budget left. */
async function reviewed(w: World): Promise<void> {
  const costDir = join(w.row.jobDir, 'nax-out', 'cost');
  await mkdir(costDir, { recursive: true });
  await writeFile(join(costDir, 'plan.jsonl'), `${JSON.stringify({ callId: 'review-call', costUsd: 0.3 })}\n`);
}

/** Every file under `dir` with its text; a socket or a missing directory contributes nothing. */
async function filesUnder(dir: string): Promise<{ path: string; text: string }[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
    const path = join(entry.parentPath, entry.name);
    return { path, text: await readFile(path, 'utf8') };
  }));
}
const fileNames = async (w: World): Promise<string[]> =>
  [...await filesUnder(w.row.jobDir), ...await filesUnder(join(w.naxHome, 'profiles'))].map((file) => file.path).sort();

describe('HostExecutor job variables: which starts ask', () => {
  test.each(['RUN', 'AGENT'] as const)('%s asks and nax gets the variables', async (command) => {
    const w = await world(command);
    const isCancelled = (): boolean => false;
    expect(await w.ex.spawn(w.row, { isCancelled })).toEqual(HANDLE);
    expect(w.asked).toEqual([{ jobId: 'cjob1', isCancelled }]);
    expect(w.calls[0]?.options.env['APP_SETTING']).toBe(SENTINEL);
  });

  test.each(['PLAN', 'REVIEW', 'FIX'] as const)('the first step of %s never asks', async (command) => {
    const w = await world(command);
    await w.ex.spawn(w.row);
    expect(w.asked).toEqual([]);
    expect(w.calls[0]?.options.env['APP_SETTING']).toBeUndefined();
  });

  test('the fix step asks, after a review step that did not, and its nax gets the variables', async () => {
    const w = await world('FIX');
    await w.ex.spawn(w.row);
    await reviewed(w);
    const isCancelled = (): boolean => false;
    await w.ex.spawnFixStep(w.row, { isCancelled });
    expect(w.asked).toEqual([{ jobId: 'cjob1', isCancelled }]);
    expect(w.calls[1]?.options.env['APP_SETTING']).toBe(SENTINEL);
    expect(w.calls[1]?.options.env['NAX_FORGE_LOGIN']).toBe(BOT);
  });

  test('every start asks afresh: nothing is kept from the one before', async () => {
    const w = await world('RUN');
    await w.ex.spawn(w.row);
    w.state.answer = granted({ APP_SETTING: 'rotated' });
    await w.ex.spawn(w.row);
    expect(w.asked).toHaveLength(2);
    expect(w.calls[1]?.options.env['APP_SETTING']).toBe('rotated');
  });

  test('a provider that hands out no variables starts nax as before', async () => {
    const w = await world('RUN', granted({}));
    await w.ex.spawn(w.row);
    expect(w.calls).toHaveLength(1);
    expect(w.log.lines.some((line) => line.message === 'job variables received')).toBe(false);
  });
});

describe('HostExecutor job variables: a refusal', () => {
  const REFUSED = 'job variables: secret store unavailable';

  test.each(['RUN', 'AGENT'] as const)('%s: nothing is started and the call writes no file', async (command) => {
    const w = await world(command, { ok: false, reason: REFUSED });
    const before = await fileNames(w);
    await expect(w.ex.spawn(w.row)).rejects.toThrow(new Error(REFUSED));
    expect(w.calls).toEqual([]);
    expect(await fileNames(w)).toEqual(before);
    await expect(stat(join(w.row.jobDir, 'agent-task.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('the fix step: nothing is started, the review profile stands and no token file is written', async () => {
    const w = await world('FIX', { ok: false, reason: REFUSED });
    await reviewed(w);
    const before = await fileNames(w);
    const profile = await readFile(jobProfilePath(w.naxHome, 'cjob1'), 'utf8');
    await expect(w.ex.spawnFixStep(w.row)).rejects.toThrow(new Error(REFUSED));
    expect(w.calls).toEqual([]);
    expect(await fileNames(w)).toEqual(before);
    expect(await readFile(jobProfilePath(w.naxHome, 'cjob1'), 'utf8')).toBe(profile);
  });

  test('cancelled is passed on as it is', async () => {
    const w = await world('RUN', { ok: false, reason: 'cancelled' });
    await expect(w.ex.spawn(w.row)).rejects.toThrow(new Error('cancelled'));
    expect(w.calls).toEqual([]);
  });

  test.each(['PATH', 'NAX_GLOBAL_CONFIG_DIR', 'KODA_PROVIDER_CRED_SOCKET', 'NAX_FORGE_TOKEN_FILE', 'not-a-name'])(
    'a granted variable named %s refuses the whole answer', async (name) => {
      const w = await world('RUN', granted({ APP_SETTING: SENTINEL, [name]: SENTINEL }));
      await expect(w.ex.spawn(w.row)).rejects.toThrow(new Error('job variables: invalid answer'));
      expect(w.calls).toEqual([]);
    },
  );
});

describe('HostExecutor job variables: no value is written or logged', () => {
  test.each(['RUN', 'AGENT', 'FIX'] as const)('%s', async (command) => {
    const w = await world(command);
    await w.ex.spawn(w.row);
    if (command === 'FIX') {
      await reviewed(w);
      await w.ex.spawnFixStep(w.row);
    }
    expect(w.calls.at(-1)?.options.env['APP_SETTING']).toBe(SENTINEL);
    expect(w.calls.at(-1)?.argv.join(' ')).not.toContain(SENTINEL);
    const files = [...await filesUnder(w.row.jobDir), ...await filesUnder(join(w.naxHome, 'profiles'))];
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((file) => file.text.includes(SENTINEL)).map((file) => file.path)).toEqual([]);
    expect(JSON.stringify(w.log.lines)).not.toContain(SENTINEL);
    expect(w.log.lines).toContainEqual({ level: 'info', message: 'job variables received', fields: { jobId: 'cjob1', count: 1 } });
  });
});

const SECRET = 'sentinel-masked-value';
const MASKED: MaskedVariable[] = [{ name: 'B_KEY', hosts: ['api.example.com'] }, { name: 'A_KEY', hosts: ['api.example.com', 'registry.npmjs.org'] }];
const OVERLAY = {
  network: { allowedDomains: ['registry.npmjs.org', 'api.example.com'] },
  credentials: { maskedEnv: [{ name: 'B_KEY', injectHosts: ['api.example.com'] }, { name: 'A_KEY', injectHosts: ['api.example.com', 'registry.npmjs.org'] }] },
};
const PRIVATE = ['/runner/identity.json'];
const UNAVAILABLE = 'masked variables: secret store unavailable';
const MASKING_COMMANDS = ['RUN', 'AGENT', 'FIX'] as const;
const RELAY = { url: 'http://127.0.0.1:1/approvals', secret: 'relay-test' };

interface MaskedOptions {
  masked?: MaskedVariable[];
  /** The repository's own allow-list; null leaves its network open. */
  allowed?: string[] | null;
  answers?: (name: string) => MaskedValueAnswer;
  without?: 'maskedValue' | 'rulesCheck' | 'socket';
  /** The repository's config has a `credentials` block of its own. */
  ownMasks?: boolean;
  /** The job asks for approval of its commands, so its first profile holds a relay. */
  relay?: boolean;
  /** Read denies of the repository's own, as the job check found them. */
  repoDenyRead?: string[];
  /** Serves the job's socket; absent, the start is told a path nothing listens on. */
  serve?: (job: JobRow, naxHome: string) => Promise<string>;
}

type Profile = { execution: { sandbox: Record<string, unknown> & { credentials?: unknown; network?: { allowedDomains?: string[] } } } };

/** Answers `config` as nax does: the job's own profile over the repository's allow-list, its masks hidden. */
function resolvingNax(naxHome: string, allowed: string[] | null, ownMasks: boolean, state: { override?: (sandbox: Record<string, unknown>) => NaxResult | undefined }, events: string[]): NaxCli {
  return {
    run: async (): Promise<NaxResult> => {
      events.push('config');
      const profile = JSON.parse(await readFile(jobProfilePath(naxHome, 'cjob1'), 'utf8')) as Profile;
      const { credentials, ...rest } = profile.execution.sandbox;
      const network = rest.network ?? (allowed === null ? undefined : { allowedDomains: allowed });
      const sandbox = { ...rest, ...(network === undefined ? {} : { network }), ...(credentials === undefined && !ownMasks ? {} : { credentials: '***' }) };
      return state.override?.(profile.execution.sandbox) ?? json({ requirements: { transport: 'native' }, config: { execution: { sandbox } } });
    },
  };
}

/** A checkout whose job has masked variables, with a nax that resolves the written profile. */
async function maskedWorld(command: Command, options: MaskedOptions = {}) {
  const { masked = MASKED, allowed = ['registry.npmjs.org'], answers = () => ({ ok: true, value: SECRET }), without, ownMasks = false, relay = false } = options;
  const base = await tmp.make('masks');
  const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'x', '.nax/features/feat/prd.json': PRD } });
  const workspaceRoot = join(base, 'ws');
  const naxHome = join(base, 'naxhome');
  const assign: AssignPayload = {
    jobId: 'cjob1', command, repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
    ref: 'main', feature: 'feat', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
    gitIdentity: { name: BOT, email: 'bot@x' }, ...COMMAND_ASSIGN[command], ...(relay ? { bashMode: 'gated' as const } : {}),
  };
  const row: JobRow = Journal.open(':memory:').insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: jobDirFor(workspaceRoot, assign.jobId) }).row;
  const events: string[] = [];
  const notices: string[] = [];
  const asked: boolean[] = [];
  const calls: { argv: readonly string[]; options: SpawnNaxOptions }[] = [];
  const nax: { override?: (sandbox: Record<string, unknown>) => NaxResult | undefined; startError?: Error } = {};
  const credentials: CredentialProvider = {
    acquire: async () => ({ ok: true, credentials: { helper: null, binDir: null } }),
    release: async () => undefined,
    freshToken: async () => ({ ok: true, token: 'tok-x' }),
    forgeTokens: forgeTokensIn(join(await tmp.make('f'), 's')),
    ...(without === 'socket' ? {} : { serveProviderKeys: async (job: JobRow) => options.serve?.(job, naxHome) ?? join(job.jobDir, 'provider.sock') }),
    releaseProviderKeys: async () => undefined,
    jobVariables: async (_job, _isCancelled, wantsMasked) => {
      asked.push(wantsMasked === true);
      return { ok: true, variables: { APP_SETTING: SENTINEL }, ...(masked.length === 0 ? {} : { masked }) };
    },
    ...(without === 'maskedValue' ? {} : { maskedValue: async (_job: JobRow, name: string) => { events.push(`value:${name}`); return answers(name); } }),
  };
  const log = createMemoryLogger();
  const capabilities = { nax: { version: '0.96.25', protocols: ['native'] }, providerVault: true } as unknown as RunnerCapabilities;
  const ex = new HostExecutor({
    config: { workspaceRoot, naxCommand: ['nax'], naxHome }, git: createGit(), log, nowMs: () => Date.now(), credentials,
    ...(options.repoDenyRead === undefined ? {} : { jobCheck: { check: async () => ({ ok: true as const, denyRead: options.repoDenyRead ?? [], allowWrite: [] }) } }),
    approvals: relay ? { ...NO_APPROVALS, open: async () => RELAY } : NO_APPROVALS, privatePaths: async () => PRIVATE, allowLocalCloneUrls: true, capabilities: () => capabilities,
    ...(without === 'rulesCheck' ? {} : { rulesCheck: new NaxJobRulesCheck({ nax: resolvingNax(naxHome, allowed, ownMasks, nax, events) }) }),
    spawnNax: (argv, spawnOptions) => {
      events.push('nax');
      if (nax.startError) throw nax.startError;
      calls.push({ argv, options: spawnOptions });
      return HANDLE;
    },
  });
  expect((await ex.prepare(row)).ok).toBe(true);
  const profile = async (): Promise<Profile> => JSON.parse(await readFile(jobProfilePath(naxHome, 'cjob1'), 'utf8')) as Profile;
  if (command === 'FIX') {
    await ex.spawn(row);
    await mkdir(join(row.jobDir, 'nax-out', 'cost'), { recursive: true });
    await writeFile(join(row.jobDir, 'nax-out', 'cost', 'plan.jsonl'), `${JSON.stringify({ callId: 'c', costUsd: 0.3 })}\n`);
  }
  const before = events.length;
  const startsBefore = calls.length;
  const onNotice = (message: string): void => { notices.push(message); };
  const start = (isCancelled?: () => boolean): Promise<SpawnHandle> => command === 'FIX'
    ? ex.spawnFixStep(row, { onNotice, isCancelled })
    : ex.spawn(row, { onNotice, isCancelled });
  return {
    ex, row, naxHome, asked, notices, log, nax, profile, start,
    since: () => events.slice(before), started: () => calls.slice(startsBefore),
  };
}

const masksOf = (profile: Profile) => ({ network: profile.execution.sandbox.network, credentials: profile.execution.sandbox.credentials });
const NO_MASKS = { network: undefined, credentials: undefined };

describe.each([...MASKING_COMMANDS])('HostExecutor masked variables: %s', (command) => {
  test('starts with masks in the profile and no value anywhere', async () => {
    const w = await maskedWorld(command);
    expect(await w.start()).toEqual(HANDLE);
    expect(masksOf(await w.profile())).toEqual(OVERLAY);
    expect(w.asked).toEqual([true]);
    const [nax] = w.started();
    expect(nax?.options.env['APP_SETTING']).toBe(SENTINEL);
    expect(JSON.stringify({ env: nax?.options.env, argv: nax?.argv, lines: w.log.lines, notices: w.notices })).not.toContain(SECRET);
    const files = [...await filesUnder(w.row.jobDir), ...await filesUnder(join(w.naxHome, 'profiles'))];
    expect(files.filter((file) => file.text.includes(SECRET))).toEqual([]);
  });

  test('keeps every other key of the profile', async () => {
    const w = await maskedWorld(command, { relay: true });
    const before = await w.profile() as unknown as Record<string, unknown>;
    await w.start();
    const { network: _network, credentials: _credentials, ...sandbox } = (await w.profile()).execution.sandbox;
    const profile = await w.profile() as unknown as Record<string, unknown>;
    expect(sandbox).toEqual({ enabled: true, filesystem: { denyRead: PRIVATE, allowWrite: [] } });
    expect(profile['quality']).toEqual({ extraStripEnvVars: ['KODA_PROVIDER_CRED_SOCKET'] });
    // The fix step writes a profile of its own, with the bot's limit and no relay.
    if (command === 'FIX') {
      expect(profile['bot']).toEqual({ costLimit: 4.7 });
      return;
    }
    expect(profile['interaction']).toEqual(before['interaction']);
    expect(profile['interaction']).toMatchObject({ plugin: 'webhook', config: { url: RELAY.url, secret: RELAY.secret } });
    expect(profile['execution']).toMatchObject({ bashApproval: 'gated', approvalTimeout: 600_000 });
    expect(profile['name']).toBe(before['name']);
    expect(profile['outputDir']).toBe(join(w.row.jobDir, 'nax-out'));
  });

  test('reads each value once before the start', async () => {
    const w = await maskedWorld(command);
    await w.start();
    expect(w.since()).toEqual(['config', 'value:B_KEY', 'value:A_KEY', 'config', 'nax']);
  });

  test.each([
    ['store_unavailable', UNAVAILABLE],
    ['job_not_active', UNAVAILABLE],
    ['not_eligible', UNAVAILABLE],
    ['unavailable', UNAVAILABLE],
    ['not_usable', 'masked variables: value not usable'],
    ['timeout', 'masked variables: timeout'],
  ] as const)('does not start when a value cannot be read: %s', async (reason, message) => {
    const w = await maskedWorld(command, { answers: () => ({ ok: false, reason }) });
    await expect(w.start()).rejects.toThrow(new Error(message));
    expect(w.since()).toEqual(['config', 'value:B_KEY']);
    expect(w.started()).toEqual([]);
    expect(masksOf(await w.profile())).toEqual(NO_MASKS);
  });

  test('starts without masks and gives notice', async () => {
    const w = await maskedWorld(command, { allowed: null });
    await w.start();
    expect(w.notices).toEqual(['masked variables withheld: open_network (A_KEY, B_KEY)']);
    // Asked for the config once and for no value; the fix step also checks the profile it wrote.
    expect(w.since()).toEqual(command === 'FIX' ? ['config', 'config', 'nax'] : ['config', 'nax']);
    expect(masksOf(await w.profile())).toEqual(NO_MASKS);
    expect(w.started()[0]?.options.env['APP_SETTING']).toBe(SENTINEL);
  });

  test('gives notice of a helper it cannot ask', async () => {
    const w = await maskedWorld(command, { without: 'maskedValue' });
    await w.start();
    expect(w.notices).toEqual(['masked variables withheld: no_helper (A_KEY, B_KEY)']);
    expect(w.started()).toHaveLength(1);
  });

  test('does not read the config when there is nothing masked, nor ask nax again', async () => {
    const w = await maskedWorld(command, { masked: [] });
    await w.start();
    // The fix step writes a profile of its own, which is checked as before; the other starts ask nothing.
    expect(w.since()).toEqual(command === 'FIX' ? ['config', 'nax'] : ['nax']);
    expect(w.notices).toEqual([]);
  });

  test('does not start when the private read rules are gone after the masks were added', async () => {
    const w = await maskedWorld(command);
    w.nax.override = (sandbox) => sandbox['credentials'] === undefined ? undefined
      : json({ requirements: { transport: 'native' }, config: { execution: { sandbox: { ...sandbox, credentials: '***', filesystem: { denyRead: [] } } } } });
    await expect(w.start()).rejects.toThrow(new Error('sandbox rules not applied'));
    expect(w.started()).toEqual([]);
    expect(masksOf(await w.profile())).toEqual(NO_MASKS);
  });

  test('a config that cannot be read', async () => {
    const w = await maskedWorld(command);
    w.nax.override = () => naxError('CONFIG_INVALID');
    await expect(w.start()).rejects.toThrow(new Error('masked variables: nax config not readable'));
    expect(w.started()).toEqual([]);
  });

  test('a second attempt of a job: its own earlier masks are not taken for the repository\'s', async () => {
    const w = await maskedWorld(command);
    await w.start();
    await w.start();
    expect(w.notices).toEqual([]);
    expect(w.started()).toHaveLength(2);
    expect(masksOf(await w.profile())).toEqual(OVERLAY);
  });

  test('a cancel during the reads ends as a cancel during job variables does', async () => {
    const w = await maskedWorld(command, { answers: () => ({ ok: false, reason: 'cancelled' }) });
    await expect(w.start(() => false)).rejects.toThrow(new Error('cancelled'));
    expect(w.started()).toEqual([]);
    expect(masksOf(await w.profile())).toEqual(NO_MASKS);
  });

  test('a halt during the check after the masks ends as a cancel, with no masks left', async () => {
    const w = await maskedWorld(command);
    let halted = false;
    w.nax.override = (sandbox) => {
      if (sandbox['credentials'] !== undefined) halted = true;
      return undefined;
    };
    await expect(w.start(() => halted)).rejects.toThrow(new Error('cancelled'));
    expect(halted).toBe(true);
    expect(w.started()).toEqual([]);
    expect(masksOf(await w.profile())).toEqual(NO_MASKS);
  });

  test.each([
    ['the runner\'s own files, it does not start', PRIVATE, 'sandbox rules not applied'],
    ['only what the repository denies to read, it starts', ['/repo/secrets'], null],
  ] as const)('when the config read after the masks may write %s', async (_name, allowWrite, refusal) => {
    const w = await maskedWorld(command, { repoDenyRead: ['/repo/secrets'] });
    w.nax.override = (sandbox) => sandbox['credentials'] === undefined ? undefined : json({
      requirements: { transport: 'native' },
      config: { execution: { sandbox: { ...sandbox, credentials: '***', filesystem: { ...(sandbox['filesystem'] as object), allowWrite } } } },
    });
    if (refusal === null) {
      expect(await w.start()).toEqual(HANDLE);
      return;
    }
    await expect(w.start()).rejects.toThrow(new Error(refusal));
    expect(w.started()).toEqual([]);
    expect(masksOf(await w.profile())).toEqual(NO_MASKS);
  });

  test('does not start without the socket nax reads the values from', async () => {
    const w = await maskedWorld(command, { without: 'socket' });
    await expect(w.start()).rejects.toThrow(new Error(UNAVAILABLE));
    expect(w.started()).toEqual([]);
    expect(masksOf(await w.profile())).toEqual(NO_MASKS);
  });

  test('does not start with masks to deliver and no rules check', async () => {
    const w = await maskedWorld(command, { without: 'rulesCheck' });
    await expect(w.start()).rejects.toThrow(new Error('sandbox rules not applied'));
    expect(w.started()).toEqual([]);
  });

  test('takes the masks out again when nax cannot be started', async () => {
    const w = await maskedWorld(command);
    w.nax.startError = new Error('spawn refused');
    await expect(w.start()).rejects.toThrow(new Error('spawn refused'));
    expect(masksOf(await w.profile())).toEqual(NO_MASKS);
  });
});

describe('HostExecutor masked variables: the review step of a FIX', () => {
  test('asks for nothing', async () => {
    const w = await maskedWorld('REVIEW');
    await w.start();
    expect(w.asked).toEqual([]);
    expect(masksOf(await w.profile())).toEqual(NO_MASKS);
  });
});

// The nax sandbox withholds real Unix socket binding.
describe.skipIf(isNaxSandboxed())('HostExecutor masked variables: what the job socket then answers', () => {
  /** A real broker for the job's socket, gated by the profile the executor writes. */
  async function socketWorld(options: MaskedOptions) {
    const socketDir = await mkdtemp(join(tmpdir(), 'mv-x-'));
    const cache = new MaskedValueCache();
    let broker: CredentialBroker | undefined;
    const serve = (job: JobRow, naxHome: string): Promise<string> => {
      broker ??= new CredentialBroker({
        tokens: new TokenCache({ refreshMarginMs: 240_000, cooldownMs: 30_000 }), maskedValues: cache,
        maskedNames: (jobId) => readProfileMaskedNames(naxHome, jobId), socketDir: join(socketDir, 's'), runnerId: 'r1',
        selfCommand: ['/k/koda-runner'], nowMs: () => Date.now(), sleep: (ms) => Bun.sleep(ms),
        timing: { waitMs: 2_000, serveWaitMs: 2_000, pollMs: 10, providerKeyWaitMs: 2_000 },
      });
      return broker.serveProviderKeys(job);
    };
    const w = await maskedWorld('RUN', { ...options, serve });
    await w.start();
    const path = w.started()[0]?.options.env[PROVIDER_CRED_SOCKET_ENV] ?? '';
    const close = async (): Promise<void> => {
      await broker?.closeAll();
      await rm(socketDir, { recursive: true, force: true });
    };
    return { w, cache, path, close };
  }

  test('a repository with its own masks for the same name gets nothing from koda', async () => {
    const s = await socketWorld({ ownMasks: true });
    try {
      expect(s.w.notices).toEqual(['masked variables withheld: repository_masks (A_KEY, B_KEY)']);
      expect(await within(requestSecret(s.path, 'A_KEY'), 'the answer')).toEqual({ ok: false, reason: 'none' });
      expect(s.cache.requests()).toEqual([]);
    } finally {
      await s.close();
    }
  });

  test('a name koda masked is asked of the API', async () => {
    const s = await socketWorld({});
    try {
      const answer = requestSecret(s.path, 'A_KEY');
      await waitFor(() => s.cache.requests().length === 1, { message: 'the request never reached the queue' });
      s.cache.apply(s.cache.requests(), [{ jobId: 'cjob1', name: 'A_KEY', value: SECRET }], [], [], true);
      expect(await within(answer, 'the answer')).toEqual({ ok: true, value: SECRET });
    } finally {
      await s.close();
    }
  });
});

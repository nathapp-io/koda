import { describe, expect, test } from 'bun:test';
import type { AssignPayload, RunnerCapabilities } from '@nathapp/fleet-protocol';
import type { JobRow } from '../journal/types';
import type { NaxCli } from '../nax/nax-cli';
import { FakeNaxCli, TIMED_OUT, json, naxError, type NaxAnswers } from '../../test/helpers/fake-nax-cli';
import { NaxJobCheck, StaticJobCheck, firstMismatch, type JobCheck } from './job-check';

const REPO = '/w/acme/app';

/** The refusal alone, null for a job the check passes: what most of these specs are about. */
const reasons = (check: JobCheck) => ({
  check: async (job: JobRow, repoDir: string) => {
    const verdict = await check.check(job, repoDir);
    return verdict.ok ? null : verdict.reason;
  },
});
const CAPS: RunnerCapabilities = {
  nax: { version: '0.83.1', protocols: ['native'] }, sandbox: { available: true, probedAt: '2026-10-01T00:00:00.000Z' },
  profiles: {}, credentials: [], tools: { git: true, gh: true, glab: false }, executors: ['host'],
};
const DEEPSEEK = { providerId: 'deepseek', stored: { kind: 'api-key', expired: false }, ambient: false, available: true };
const NONE = { transport: 'native' as const, providers: [], sandbox: false };

/** The row the check is asked about: C10 reads `jobId`/`leaseEpoch` to resolve a provider through the job's socket. */
const row = (profiles: readonly string[] = [], command: JobRow['command'] = 'RUN'): JobRow => ({
  jobId: 'job-1', leaseEpoch: 2, command, state: 'ASSIGNED', repoKey: 'acme/app', branch: null, pid: null, pgid: null,
  naxRunId: null, logPath: null, jobDir: '/w/.jobs/job-1', cancelRequestedAt: null, resultBranch: null, resultSha: null,
  createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', doneAt: null,
  assign: { command, profiles: [...profiles] } as unknown as AssignPayload,
});

function checker(answers: NaxAnswers, capabilities: RunnerCapabilities | null = CAPS) {
  const nax = new FakeNaxCli(answers);
  return { nax, check: (profiles: string[] = [], command: JobRow['command'] = 'RUN') => reasons(new NaxJobCheck({ nax, capabilities: () => capabilities })).check(row(profiles, command), REPO) };
}

describe('NaxJobCheck (D104)', () => {
  test.each(['RUN', 'REVIEW', 'FIX', 'AGENT', 'PHASE'] as const)('US-001 sandbox requirement applies to %s even if its profile chain says false', async (command) => {
    const unavailable = { ...CAPS, sandbox: { available: false, error: 'bwrap', probedAt: '2026-10-01T00:00:00.000Z' } };
    expect(await checker({ config: { default: NONE } }, unavailable).check([], command)).toBe('capability mismatch: sandbox');
  });

  test('US-001 PLAN does not force a sandbox requirement', async () => {
    const unavailable = { ...CAPS, sandbox: { available: false, error: 'bwrap', probedAt: '2026-10-01T00:00:00.000Z' } };
    expect(await checker({ config: { default: NONE } }, unavailable).check([], 'PLAN')).toBeNull();
  });

  test('US-001 a missing capability report still passes the forced sandbox check', async () => {
    expect(await checker({ config: { default: NONE } }, null).check([], 'RUN')).toBeNull();
  });

  test('no profiles: trust, then the clone\'s default config (no --profile); nothing needed means no auth listing', async () => {
    const c = checker({ config: { default: NONE } });
    expect(await c.check()).toBeNull();
    expect(c.nax.calls).toEqual([
      { args: ['trust', 'check', '--json', REPO], cwd: REPO },
      { args: ['config', '-d', REPO, '--json'], cwd: REPO },
    ]);
  });
  test('the chain is joined with commas; needed providers are checked against a fresh listing', async () => {
    const c = checker({ config: { 'fast,review': { transport: 'native', providers: ['deepseek'], sandbox: false } }, auth: [DEEPSEEK] });
    expect(await c.check(['fast', 'review'])).toBeNull();
    expect(c.nax.calls.map((call) => call.args)).toEqual([
      ['trust', 'check', '--json', REPO],
      ['config', '-d', REPO, '--profile', 'fast,review', '--json'],
      ['auth', 'list', '--json', 'deepseek'],
    ]);
  });
  test('an untrusted clone is `project untrusted`, and no credential listing is asked', async () => {
    const c = checker({ trusted: false });
    expect(await c.check()).toBe('project untrusted');
    expect(c.nax.calls.map((call) => call.args[0])).not.toContain('auth');
  });
  test('a failed trust check is `trust check failed: <code>`', async () => {
    expect(await checker({ trusted: naxError('TRUST_STORE_UNREADABLE') }).check()).toBe('trust check failed: TRUST_STORE_UNREADABLE');
  });
  test('a chain nax cannot resolve is `profile resolve failed (<code>)`', async () => {
    expect(await checker({}).check(['nope'])).toBe('capability mismatch: profile resolve failed (PROFILE_NOT_FOUND)');
    expect(await checker({ config: { default: json({ requirements: {} }) } }).check()).toBe('capability mismatch: profile resolve failed (NAX_OUTPUT_UNPARSEABLE)');
  });
  test('an acp chain on a machine without acp is `protocol acp`', async () => {
    expect(await checker({ config: { cross: { transport: 'acp', providers: [], sandbox: false } } }).check(['cross'])).toBe('capability mismatch: protocol acp');
  });
  test('D99: a provider nax does not list is unavailable, never missing — the same answer the probe gives', async () => {
    const needs = { config: { fast: { transport: 'native' as const, providers: ['zai'], sandbox: false } } };
    expect(await checker({ ...needs, auth: json({ source: 'file', providers: [] }) }).check(['fast'])).toBe('capability mismatch: provider zai unavailable');
    expect(await checker({ ...needs, auth: json({ source: 'file', providers: [{ providerId: 'zai', stored: null, ambient: 'no', available: true }] }) }).check(['fast']))
      .toBe('capability mismatch: provider zai unavailable');
  });
  test('a provider nax lists as unusable is unavailable; a failed listing says so', async () => {
    const needs = { config: { fast: { transport: 'native' as const, providers: ['zai'], sandbox: false } } };
    expect(await checker(needs).check(['fast'])).toBe('capability mismatch: provider zai unavailable');
    expect(await checker({ ...needs, auth: naxError('CREDENTIAL_FILE_UNREADABLE') }).check(['fast'])).toBe('capability mismatch: auth list failed (CREDENTIAL_FILE_UNREADABLE)');
  });
  test('a sandbox chain on a machine whose sandbox is unavailable is `sandbox`', async () => {
    const unavailable = { ...CAPS, sandbox: { available: false, error: 'bwrap', probedAt: '2026-10-01T00:00:00.000Z' } };
    expect(await checker({ config: { safe: { transport: 'native', providers: [], sandbox: true } } }, unavailable).check(['safe'])).toBe('capability mismatch: sandbox');
  });
  test('the trust check and the chain resolve overlap, so a job is not serialized behind nax', async () => {
    const inner = new FakeNaxCli({ config: { default: NONE } });
    const started: string[] = [];
    let releaseTrust: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => { releaseTrust = resolve; });
    const nax: NaxCli = {
      async run(args, options) {
        started.push(args[0] ?? '');
        if (args[0] === 'config') releaseTrust();   // only a concurrent chain resolve can unblock the trust check
        if (args[0] === 'trust') await pending;
        return inner.run(args, options);
      },
    };
    const check = reasons(new NaxJobCheck({ nax, capabilities: () => CAPS })).check(row(), REPO);
    const settled = await Promise.race([
      check,
      new Promise<never>((_resolve, reject) => { setTimeout(() => reject(new Error('the chain resolve never started while the trust check was pending')), 500); }),
    ]);
    expect(settled).toBeNull();
    expect(started).toEqual(['trust', 'config']);
  });
  test('#207: a chain whose interaction plugin cannot start is refused, before credentials are listed', async () => {
    const tg = { ...NONE, providers: ['deepseek'], interaction: { plugin: 'telegram', status: 'failed', code: 'TELEGRAM_NOT_CONFIGURED' } };
    const c = checker({ config: { fast: tg }, auth: [DEEPSEEK] });
    expect(await c.check(['fast'])).toBe('capability mismatch: interaction telegram (TELEGRAM_NOT_CONFIGURED)');
    expect(c.nax.calls.map((call) => call.args[0])).not.toContain('auth');
  });
  test('#207: the base config (no profiles) is checked the same way', async () => {
    const c = checker({ config: { default: { ...NONE, interaction: { plugin: null, status: 'failed' } } } });
    expect(await c.check()).toBe('capability mismatch: interaction unknown (INTERACTION_INIT_FAILED)');
  });
  test('#207: ok, skipped and absent results pass', async () => {
    expect(await checker({ config: { default: { ...NONE, interaction: { plugin: 'telegram', status: 'ok' } } } }).check()).toBeNull();
    expect(await checker({ config: { default: { ...NONE, interaction: { plugin: null, status: 'skipped' } } } }).check()).toBeNull();
    expect(await checker({ config: { default: NONE } }).check()).toBeNull();
  });
  test('#207: trust still comes first', async () => {
    const c = checker({ trusted: false, config: { default: { ...NONE, interaction: { plugin: 'telegram', status: 'failed', code: 'X' } } } });
    expect(await c.check()).toBe('project untrusted');
  });
  test('every call carries the job check timeout, not the probe 30s one', async () => {
    const nax = new FakeNaxCli({ config: { fast: { transport: 'native', providers: ['deepseek'], sandbox: false } }, auth: [DEEPSEEK] });
    await reasons(new NaxJobCheck({ nax, capabilities: () => CAPS, timeoutMs: 1_234 })).check(row(['fast']), REPO);
    expect(nax.calls.map((call) => call.timeoutMs)).toEqual([1_234, 1_234, 1_234]);
  });
  test('the concurrent chain resolve still overlaps when the job is a full row (D111 path unchanged)', async () => {
    const inner = new FakeNaxCli({ config: { fast: { transport: 'native', providers: ['deepseek'], sandbox: false } }, auth: [DEEPSEEK] });
    expect(await reasons(new NaxJobCheck({ nax: inner, capabilities: () => ({ ...CAPS, providerVault: true }) })).check(row(['fast']), REPO)).toBeNull();
  });

  /**
   * C10 (branch review B1): on a vault runner `nax auth list` cannot see a koda key, so a provider the machine holds no
   * local credential for is resolved through the job's own provider-key socket before it is refused.
   */
  describe('C10: vault-backed providers', () => {
    const needs = (providers: string[]) => ({ config: { fast: { transport: 'native' as const, providers, sandbox: false } }, auth: json({ source: 'file', providers: [] }) });
    const vault = (caps: Partial<RunnerCapabilities>, granted: readonly string[]) =>
      reasons(new NaxJobCheck({
        nax: new FakeNaxCli(needs(['openrouter'])),
        capabilities: () => ({ ...CAPS, ...caps }),
        providerKey: async (_job, providerId) => granted.includes(providerId),
      }));

    test('a grant satisfies the profile instead of `provider openrouter unavailable`', async () => {
      expect(await vault({ providerVault: true }, ['openrouter']).check(row(['fast']), REPO)).toBeNull();
    });
    test('no grant keeps the refusal, naming the provider', async () => {
      expect(await vault({ providerVault: true }, []).check(row(['fast']), REPO)).toBe('capability mismatch: provider openrouter unavailable');
    });
    test('without the capability the socket is never asked', async () => {
      const asked: string[] = [];
      const check = reasons(new NaxJobCheck({
        nax: new FakeNaxCli(needs(['openrouter'])), capabilities: () => CAPS,
        providerKey: async (_job, providerId) => { asked.push(providerId); return true; },
      }));
      expect(await check.check(row(['fast']), REPO)).toBe('capability mismatch: provider openrouter unavailable');
      expect(asked).toEqual([]);
    });
    test('a locally available provider is not asked of the socket at all', async () => {
      const asked: string[] = [];
      const check = reasons(new NaxJobCheck({
        nax: new FakeNaxCli({ config: { fast: { transport: 'native', providers: ['deepseek'], sandbox: false } }, auth: [DEEPSEEK] }),
        capabilities: () => ({ ...CAPS, providerVault: true }),
        providerKey: async (_job, providerId) => { asked.push(providerId); return false; },
      }));
      expect(await check.check(row(['fast']), REPO)).toBeNull();
      expect(asked).toEqual([]);
    });
    test('each lookup is one provider, in requirement order', async () => {
      const asked: Array<[string, string]> = [];
      const check = reasons(new NaxJobCheck({
        nax: new FakeNaxCli({ config: { fast: { transport: 'native', providers: ['openrouter', 'deepseek'], sandbox: false } }, auth: [DEEPSEEK] }),
        capabilities: () => ({ ...CAPS, providerVault: true }),
        providerKey: async (job, providerId) => { asked.push([job.jobId, providerId]); return true; },
      }));
      expect(await check.check(row(['fast']), REPO)).toBeNull();
      expect(asked).toEqual([['job-1', 'openrouter']]);
    });
    test('a lookup that throws is no grant, bounded by the job check timeout', async () => {
      const throwing = reasons(new NaxJobCheck({
        nax: new FakeNaxCli(needs(['openrouter'])), capabilities: () => ({ ...CAPS, providerVault: true }),
        providerKey: async () => { throw new Error('socket gone'); },
      }));
      expect(await throwing.check(row(['fast']), REPO)).toBe('capability mismatch: provider openrouter unavailable');
      const hanging = reasons(new NaxJobCheck({
        nax: new FakeNaxCli(needs(['openrouter'])), capabilities: () => ({ ...CAPS, providerVault: true }), timeoutMs: 20,
        providerKey: async () => new Promise<boolean>(() => undefined),
      }));
      expect(await hanging.check(row(['fast']), REPO)).toBe('capability mismatch: provider openrouter unavailable');
    });
  });
});

describe('StaticJobCheck (D95 static capabilities, review B2)', () => {
  const UNAVAILABLE: RunnerCapabilities = { ...CAPS, sandbox: { available: false, error: 'bwrap', probedAt: '2026-10-01T00:00:00.000Z' } };
  const check = (command: JobRow['command'], capabilities: RunnerCapabilities | null) =>
    reasons(new StaticJobCheck({ nax: new FakeNaxCli(), capabilities: () => capabilities })).check(row([], command), REPO);

  test.each(['RUN', 'REVIEW', 'FIX', 'AGENT', 'PHASE'] as const)(
    'a static report with sandbox.available: false refuses %s with the sandbox mismatch',
    async (command) => {
      expect(await check(command, UNAVAILABLE)).toBe('capability mismatch: sandbox');
    },
  );

  test('PLAN is not forced, so an unavailable sandbox in the static report passes', async () => {
    expect(await check('PLAN', UNAVAILABLE)).toBeNull();
  });

  test('CONFIG_EDIT and CONFIG_DRIFT are not forced either', async () => {
    expect(await check('CONFIG_EDIT', UNAVAILABLE)).toBeNull();
    expect(await check('CONFIG_DRIFT', UNAVAILABLE)).toBeNull();
  });

  test('a static report with a working sandbox passes a forced kind', async () => {
    expect(await check('RUN', CAPS)).toBeNull();
  });

  test('no report yet passes, as the nax-mode check does', async () => {
    expect(await check('RUN', null)).toBeNull();
  });

  test('it needs no nax: the static report alone decides, so static mode never probes', async () => {
    expect(await reasons(new StaticJobCheck({ nax: new FakeNaxCli(), capabilities: () => UNAVAILABLE })).check(row([], 'RUN'), REPO)).toBe('capability mismatch: sandbox');
  });
});

describe('the sandbox read denies a verdict carries', () => {
  const own = { ...NONE, denyRead: ['secrets/local', '~/notes'], allowWrite: ['~/.cache/tool'] };

  test('the resolved config\'s entries, as written, with or without a capability report', async () => {
    for (const capabilities of [CAPS, null]) {
      const check = new NaxJobCheck({ nax: new FakeNaxCli({ config: { default: own } }), capabilities: () => capabilities });
      expect(await check.check(row(), REPO)).toEqual({ ok: true, denyRead: ['secrets/local', '~/notes'], allowWrite: ['~/.cache/tool'] });
    }
  });

  test('static mode resolves the job\'s chain in the clone for the list alone, checking no capability', async () => {
    const nax = new FakeNaxCli({ config: { 'fast,review': { transport: 'acp', providers: ['zai'], sandbox: true, denyRead: ['secrets/local'] } } });
    const check = new StaticJobCheck({ nax, capabilities: () => CAPS, timeoutMs: 1_234 });
    expect(await check.check(row(['fast', 'review']), REPO)).toEqual({ ok: true, denyRead: ['secrets/local'], allowWrite: [] });
    expect(nax.calls).toEqual([{ args: ['config', '-d', REPO, '--profile', 'fast,review', '--json'], cwd: REPO, timeoutMs: 1_234 }]);
  });

  test('static mode refuses a job whose config cannot be resolved or read', async () => {
    for (const answer of [naxError('CONFIG_PARSE_ERROR'), TIMED_OUT, json({ config: {} })]) {
      const check = new StaticJobCheck({ nax: new FakeNaxCli({ config: { default: answer } }), capabilities: () => CAPS });
      expect(await check.check(row(), REPO)).toMatchObject({ ok: false, reason: 'sandbox rules not readable' });
    }
  });

  test.each([['nax', NaxJobCheck], ['static', StaticJobCheck]] as const)('a %s-mode job is refused when the writable paths cannot be read', async (_mode, Check) => {
    const report = json({ requirements: { transport: 'native', providers: [], sandbox: false }, config: { execution: { sandbox: { filesystem: { allowWrite: ['***'] } } } } });
    const check = new Check({ nax: new FakeNaxCli({ config: { default: report } }), capabilities: () => CAPS });
    expect(await check.check(row(), REPO)).toEqual({ ok: false, reason: 'sandbox rules not readable' });
  });

  test('static mode marks a config call that timed out, and nothing else, as worth asking again', async () => {
    const verdict = (answer: ReturnType<typeof naxError>) =>
      new StaticJobCheck({ nax: new FakeNaxCli({ config: { default: answer } }), capabilities: () => CAPS }).check(row(), REPO);
    expect(await verdict(TIMED_OUT)).toEqual({ ok: false, reason: 'sandbox rules not readable', timedOut: true });
    expect(await verdict(naxError('CONFIG_PARSE_ERROR'))).toEqual({ ok: false, reason: 'sandbox rules not readable' });
  });

  test('a report whose config cannot be read refuses the job', async () => {
    const report = json({ requirements: { transport: 'native', providers: [], sandbox: false }, config: {} });
    const check = new NaxJobCheck({ nax: new FakeNaxCli({ config: { default: report } }), capabilities: () => CAPS });
    expect(await check.check(row(), REPO)).toEqual({ ok: false, reason: 'sandbox rules not readable' });
  });
});

describe('firstMismatch (placement order: protocol, providers, sandbox)', () => {
  test('a provider problem is reported before a sandbox problem; a machine that meets everything is null', () => {
    const requirements = { transport: 'native' as const, providers: ['zai'], sandbox: true };
    expect(firstMismatch(requirements, CAPS, [{ providerId: 'zai', available: false, stored: null, ambient: false }])).toBe('capability mismatch: provider zai unavailable');
    expect(firstMismatch(requirements, { ...CAPS, sandbox: { available: true, probedAt: 't' } }, [{ providerId: 'zai', available: true, stored: null, ambient: true }])).toBeNull();
  });
});

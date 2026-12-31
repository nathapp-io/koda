import { ValidationAppException } from '@nathapp/nestjs-common';
import { CapabilityValidationError, MAX_PROFILE_DESCRIPTION, parseCapabilitiesCore } from './capabilities-core';
import { parseCapabilities } from './capabilities';

const cred = (over: Record<string, unknown> = {}) => ({ providerId: 'deepseek', available: true, stored: { kind: 'api-key', expired: false }, ambient: false, ...over });

const valid = {
  nax: { version: '0.83.0', protocols: ['native', 'acp'] },
  sandbox: { available: true, probedAt: '2026-09-30T00:00:00.000Z' },
  profiles: { native: { protocol: 'native', providers: ['deepseek'], sandbox: true } },
  credentials: [cred()],
  tools: { git: true, gh: true, glab: false },
  executors: ['host'],
};

const TG_FAILED = { ok: false, plugin: 'telegram', code: 'TELEGRAM_NOT_CONFIGURED' };

describe('parseCapabilities profile descriptions (US-001)', () => {
  const report = (description?: unknown, include = true) => ({ ...valid, profiles: { native: { ...valid.profiles.native, ...(include ? { description } : {}) } } });

  it('AC-1: keeps a valid profile description', () => expect(parseCapabilities(report('Native Opus, high effort')).profiles.native.description).toBe('Native Opus, high effort'));
  it('AC-2: omits a missing profile description', () => expect(parseCapabilities(report(undefined, false)).profiles.native).not.toHaveProperty('description'));
  it('AC-3: rejects an empty description', () => expect(() => parseCapabilitiesCore(report(''))).toThrow(CapabilityValidationError));
  it('AC-4: rejects a 201-character description', () => expect(() => parseCapabilitiesCore(report('x'.repeat(201)))).toThrow(CapabilityValidationError));
  it('AC-5: keeps a 200-character description unchanged', () => expect(parseCapabilities(report('x'.repeat(200))).profiles.native.description).toBe('x'.repeat(200)));
  it('AC-6: rejects a non-string description', () => expect(() => parseCapabilitiesCore(report(42))).toThrow(CapabilityValidationError));
  it('AC-7: exports the 200-character maximum', () => expect(MAX_PROFILE_DESCRIPTION).toBe(200));
  it('AC-8: rejects a lone high surrogate', () => expect(() => parseCapabilitiesCore(report('a\ud83d'))).toThrow(CapabilityValidationError));
  it("AC-14: maps invalid descriptions through fleet.capabilities", () => {
    try { parseCapabilities(report('')); throw new Error('expected validation failure'); }
    catch (error) { expect(error).toBeInstanceOf(ValidationAppException); expect((error as ValidationAppException).args).toMatchObject({ reason: 'profile native description' }); }
  });
  /**
   * Branch review B2: `Runner.capabilities` is jsonb, and Postgres refuses `\u0000` in a jsonb value, so a
   * NUL-bearing description would fail the enroll/sync write with a 500 instead of a controlled answer.
   */
  it('B2: rejects a description holding a NUL', () => expect(() => parseCapabilitiesCore(report('ok\u0000bad'))).toThrow(CapabilityValidationError));
  it('B2: answers a NUL description as the profile description refusal, not a database error', () => {
    try { parseCapabilities(report('ok\u0000bad')); throw new Error('expected validation failure'); }
    catch (error) {
      expect(error).toBeInstanceOf(ValidationAppException);
      expect((error as ValidationAppException).args).toMatchObject({ reason: 'profile native description' });
    }
  });
});

describe('parseCapabilities', () => {
  it('accepts a valid report and returns a clean copy', () => {
    const parsed = parseCapabilities({ ...valid, extra: 'dropped' });
    expect(parsed).toEqual(valid);
  });

  it.each([
    ['not an object', 'x'],
    ['an array', []],
    ['unknown protocol', { ...valid, nax: { version: '1', protocols: ['ssh'] } }],
    ['string sandbox flag', { ...valid, sandbox: { available: 'yes', probedAt: 'x' } }],
    ['bad profile', { ...valid, profiles: { p: { protocol: 'native', providers: 'deepseek', sandbox: true } } }],
    ['the pre-3a credential shape {providerId, kind}', { ...valid, credentials: [{ providerId: 'x', kind: 'api-key' }] }],
    ['a credential with a key field', { ...valid, credentials: [cred({ key: 'sk-1' })] }],
    ['a credential without available', { ...valid, credentials: [{ providerId: 'x', stored: null, ambient: false }] }],
    ['a credential without stored (stored is required: an object or null)', { ...valid, credentials: [{ providerId: 'x', available: true, ambient: false }] }],
    ['a credential with stored undefined', { ...valid, credentials: [cred({ stored: undefined })] }],
    ['a credential without ambient', { ...valid, credentials: [{ providerId: 'x', available: true, stored: null }] }],
    ['a string available flag', { ...valid, credentials: [cred({ available: 'yes' })] }],
    ['a stored kind of password', { ...valid, credentials: [cred({ stored: { kind: 'password', expired: false } })] }],
    ['a stored entry without expired', { ...valid, credentials: [cred({ stored: { kind: 'oauth' } })] }],
    ['a stored entry with a secret field', { ...valid, credentials: [cred({ stored: { kind: 'oauth', expired: false, secret: 's' } })] }],
    ['an exec status of maybe', { ...valid, credentials: [cred({ exec: 'maybe' })] }],
    ['unknown executor', { ...valid, executors: ['vm'] }],
    ['missing tools', { ...valid, tools: undefined }],
    ['no protocols (#161)', { ...valid, nax: { version: '1', protocols: [] } }],
    ['duplicate protocols', { ...valid, nax: { version: '1', protocols: ['native', 'native'] } }],
    ['a profile name with a slash', { ...valid, profiles: { 'a/b': valid.profiles.native } }],
    ['a 65-character profile name', { ...valid, profiles: { ['p'.repeat(65)]: valid.profiles.native } }],
    ['65 profiles', { ...valid, profiles: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`p${i}`, valid.profiles.native])) }],
    ['17 providers in a profile', { ...valid, profiles: { p: { protocol: 'native', providers: Array.from({ length: 17 }, (_, i) => `x${i}`), sandbox: false } } }],
    ['65 credentials', { ...valid, credentials: Array.from({ length: 65 }, (_, i) => cred({ providerId: `x${i}` })) }],
    ['an unparseable expiry', { ...valid, credentials: [cred({ stored: { kind: 'oauth', expires: 'soon', expired: false } })] }],
    ['#207: interaction with an extra key', { ...valid, interaction: { ...TG_FAILED, message: 'x' } }],
    ['#207: interaction ok as a string', { ...valid, interaction: { ok: 'no', plugin: null } }],
    ['#207: interaction null', { ...valid, interaction: null }],
    ['#207: interaction without plugin', { ...valid, interaction: { ok: true } }],
    ['#207: an empty plugin name', { ...valid, interaction: { ok: true, plugin: '' } }],
    ['#207: a 65-character plugin name', { ...valid, interaction: { ok: true, plugin: 'p'.repeat(65) } }],
    ['#207: a lowercase code', { ...valid, interaction: { ok: false, plugin: 'telegram', code: 'not_configured' } }],
    ['#207: a profile interaction with an extra key', { ...valid, profiles: { native: { ...valid.profiles.native, interaction: { ...TG_FAILED, extra: 1 } } } }],
  ])('rejects %s', (_label, raw) => {
    expect(() => parseCapabilities(raw)).toThrow(ValidationAppException);
  });

  it('#207: keeps a valid base and per-profile interaction result, and leaves them absent when absent', () => {
    const raw = {
      ...valid,
      interaction: TG_FAILED,
      profiles: { native: { ...valid.profiles.native, interaction: { ok: true, plugin: null } } },
    };
    expect(parseCapabilities(raw)).toEqual(raw);
    const plain = parseCapabilities(valid);
    expect('interaction' in plain).toBe(false);
    expect('interaction' in plain.profiles['native']).toBe(false);
  });

  it('keeps a stored oauth credential with its expiry, an exec verdict and the ambient flag', () => {
    const raw = {
      ...valid,
      credentials: [
        cred({ providerId: 'claude', stored: { kind: 'oauth', expires: '2026-10-01T00:00:00.000Z', expired: false }, exec: 'declined', ambient: true }),
        cred({ providerId: 'env-only', available: true, stored: null, ambient: true }),
        cred({ providerId: 'broken', available: false, stored: null, exec: 'error' }),
      ],
    };
    expect(parseCapabilities(raw).credentials).toEqual(raw.credentials);
  });

  it('rejects a report larger than 64 KiB', () => {
    const profiles: Record<string, unknown> = {};
    for (let i = 0; i < 2000; i += 1) profiles[`p${i}`] = { protocol: 'native', providers: ['x'.repeat(30)], sandbox: true };
    expect(() => parseCapabilities({ ...valid, profiles })).toThrow(ValidationAppException);
  });
});

/**
 * The validator itself carries no NestJS: the runner's merge gate imports this module so that proving a real report
 * passes does not depend on this app's dependency graph (apps/runner/test/live/nax-probe.live.spec.ts).
 */
describe('parseCapabilitiesCore', () => {
  it('returns the same clean copy as the NestJS wrapper', () => {
    expect(parseCapabilitiesCore({ ...valid, extra: 'dropped' })).toEqual(valid);
  });

  it('throws a plain Error carrying the reason, for every rejection the wrapper rejects', () => {
    expect(() => parseCapabilitiesCore({ ...valid, tools: undefined })).toThrow(CapabilityValidationError);
    expect(() => parseCapabilitiesCore({ ...valid, tools: undefined })).toThrow(/tools/);
    expect(() => parseCapabilitiesCore({ ...valid, executors: ['vm'] })).toThrow(/executors/);
    expect(() => parseCapabilitiesCore('x')).toThrow(CapabilityValidationError);
  });

  describe('approvals (S1.5 §3, plan D271)', () => {
    it('keeps { relay: true }', () => {
      expect(parseCapabilitiesCore({ ...valid, approvals: { relay: true } }).approvals).toEqual({ relay: true });
    });
    it('omits approvals when absent', () => {
      expect(parseCapabilitiesCore(valid)).not.toHaveProperty('approvals');
    });
    it.each([[{ relay: false }], [{ relay: 'yes' }], [{ relay: true, extra: 1 }], [true], [{}]])('refuses approvals %p', (approvals) => {
      expect(() => parseCapabilitiesCore({ ...valid, approvals })).toThrow(/approvals/);
    });
  });

  describe('botReview (fleet PR review)', () => {
    it('keeps botReview: true and omits it for legacy reports', () => {
      expect(parseCapabilities({ ...valid, botReview: true }).botReview).toBe(true);
      expect(parseCapabilities(valid)).not.toHaveProperty('botReview');
    });
    it("rejects false with reason 'botReview'", () => {
      try {
        parseCapabilities({ ...valid, botReview: false });
        throw new Error('expected validation failure');
      } catch (error) {
        expect(error).toBeInstanceOf(ValidationAppException);
        expect((error as ValidationAppException).args).toMatchObject({ reason: 'botReview' });
      }
    });
  });

  describe('botFix (fleet PR fix)', () => {
    it('AC-1: keeps botFix: true and omits it for legacy reports', () => {
      expect(parseCapabilitiesCore({ ...valid, botFix: true }).botFix).toBe(true);
      expect(parseCapabilitiesCore(valid)).not.toHaveProperty('botFix');
    });
    it("AC-2: rejects a non-true botFix value with reason 'botFix'", () => {
      expect(() => parseCapabilitiesCore({ ...valid, botFix: 'yes' })).toThrow(/botFix/);
    });
  });

  describe('configJobs (fleet S3 §3)', () => {
    it('keeps configJobs: true', () => {
      expect(parseCapabilitiesCore({ ...valid, configJobs: true }).configJobs).toBe(true);
    });
    it('omits configJobs when absent (an older runner)', () => {
      expect(parseCapabilitiesCore(valid)).not.toHaveProperty('configJobs');
    });
    it.each([[false], ['yes'], [1], [{}]])('refuses configJobs %p', (configJobs) => {
      expect(() => parseCapabilitiesCore({ ...valid, configJobs })).toThrow(CapabilityValidationError);
    });
  });

  /**
   * C10 US-007: the runner's provider-helper readiness travels as `providerVault`. Unlike the
   * `botFix` / `configJobs` flags, a non-true value is dropped rather than fatal (AC-2), which is the
   * `threadModes` precedent: the board then simply reads the runner as "vault off".
   */
  describe('providerVault (C10 US-007)', () => {
    it('AC-1: keeps providerVault: true', () => {
      expect(parseCapabilitiesCore({ ...valid, providerVault: true }).providerVault).toBe(true);
    });

    it("AC-2: drops providerVault when it is not the literal true ('yes')", () => {
      const parsed = parseCapabilitiesCore({ ...valid, providerVault: 'yes' });
      expect(parsed).not.toHaveProperty('providerVault');
      expect(parsed).toEqual(valid);
    });

    it('omits providerVault when absent (a runner without the helper)', () => {
      expect(parseCapabilitiesCore(valid)).not.toHaveProperty('providerVault');
    });
  });

  /** Dropped rather than fatal for anything but the literal `true`, like `threadModes`. */
  describe('jobVariables', () => {
    it('keeps jobVariables: true', () => {
      expect(parseCapabilitiesCore({ ...valid, jobVariables: true }).jobVariables).toBe(true);
    });

    it.each([[false], ['yes'], [1], [{}], [null]])('drops jobVariables %p', (jobVariables) => {
      const parsed = parseCapabilitiesCore({ ...valid, jobVariables });
      expect(parsed).not.toHaveProperty('jobVariables');
      expect(parsed).toEqual(valid);
    });

    it('omits jobVariables when absent (an older runner)', () => {
      expect(parseCapabilitiesCore(valid)).not.toHaveProperty('jobVariables');
    });
  });

  describe('threadVariables', () => {
    it('keeps threadVariables: true', () => {
      expect(parseCapabilitiesCore({ ...valid, threadVariables: true }).threadVariables).toBe(true);
    });

    it.each([[false], ['yes'], [1], [{}], [null]])('drops threadVariables %p', (threadVariables) => {
      expect(parseCapabilitiesCore({ ...valid, threadVariables })).toEqual(valid);
    });
  });

  /**
   * US-005: the AGENT job capability. Strict like `botFix` (a report the API accepts is what placement
   * trusts), so only the literal `true` is meaningful, a legacy runner omits the key, and `false` is a
   * malformed report rather than a supported "off" — the capability is never advertised as off.
   */
  describe('agentsRun (US-005)', () => {
    it('accepts built-in explore only alongside agentsRun', () => {
      expect(parseCapabilitiesCore({ ...valid, agentsRun: true, builtinExplore: true }).builtinExplore).toBe(true);
      expect(() => parseCapabilitiesCore({ ...valid, builtinExplore: true })).toThrow();
      expect(() => parseCapabilitiesCore({ ...valid, agentsRun: true, builtinExplore: 'true' })).toThrow();
    });

    it('AC-1: keeps agentsRun: true from the report', () => {
      expect(parseCapabilitiesCore({ ...valid, agentsRun: true }).agentsRun).toBe(true);
    });

    it('AC-1: drops the key when it is absent (a runner that cannot run agents)', () => {
      const parsed = parseCapabilitiesCore(valid);
      expect(parsed).not.toHaveProperty('agentsRun');
      expect(parsed).toEqual(valid);
    });

    it.each([[false], ['yes'], [1], [{}]])("AC-1: rejects agentsRun %p with field 'agentsRun'", (agentsRun) => {
      try {
        parseCapabilities({ ...valid, agentsRun });
        throw new Error('expected validation failure');
      } catch (error) {
        expect(error).toBeInstanceOf(ValidationAppException);
        expect((error as ValidationAppException).args).toMatchObject({ reason: 'agentsRun' });
      }
    });
  });

  /**
   * operator-actions US-007: `restart` says a service manager starts the runner again after it exits, so the sync
   * may answer `restart: true`. Strict like `worktreeCleanup`: a report the API accepts is what the operator trusts,
   * so a value other than the literal `true` is a malformed report and not a supported "off".
   */
  describe('restart (operator-actions US-007)', () => {
    it('AC-1: keeps restart: true', () => {
      expect(parseCapabilities({ ...valid, restart: true }).restart).toBe(true);
    });

    it("AC-2: rejects restart: false with reason 'restart'", () => {
      try {
        parseCapabilities({ ...valid, restart: false });
        throw new Error('expected validation failure');
      } catch (error) {
        expect(error).toBeInstanceOf(ValidationAppException);
        expect((error as ValidationAppException).args).toMatchObject({ reason: 'restart' });
      }
    });

    it("AC-2: rejects restart: 'yes' with reason 'restart'", () => {
      try {
        parseCapabilities({ ...valid, restart: 'yes' });
        throw new Error('expected validation failure');
      } catch (error) {
        expect(error).toBeInstanceOf(ValidationAppException);
        expect((error as ValidationAppException).args).toMatchObject({ reason: 'restart' });
      }
    });

    it('omits restart when absent (a runner no service manager restarts)', () => {
      const parsed = parseCapabilitiesCore(valid);
      expect(parsed).not.toHaveProperty('restart');
      expect(parsed).toEqual(valid);
    });
  });

  /**
   * thread-spec-panel-flow US-002: `threadSpecVersions` says the runner can upload a thread worktree's spec draft.
   * It is dropped rather than fatal for anything but the literal `true` (the `threadWorktrees` / `threadModes`
   * precedent): the board then simply reads the runner as "no drafts", and an older runner reports no key at all.
   */
  describe('threadSpecVersions (thread-spec-panel-flow US-002)', () => {
    it('AC-14: keeps threadSpecVersions: true from the runner\'s report', () => {
      expect(parseCapabilitiesCore({ ...valid, threadSpecVersions: true }).threadSpecVersions).toBe(true);
    });

    it.each([[false], ['yes'], [1], [{}], [null]])('AC-14: drops threadSpecVersions %p', (threadSpecVersions) => {
      const parsed = parseCapabilitiesCore({ ...valid, threadSpecVersions });
      expect(parsed).not.toHaveProperty('threadSpecVersions');
      expect(parsed).toEqual(valid);
    });

    it('omits threadSpecVersions when absent (a runner without the upload)', () => {
      expect(parseCapabilitiesCore(valid)).not.toHaveProperty('threadSpecVersions');
    });
  });
});

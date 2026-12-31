import { DASH_NOW, DASH_THRESHOLDS, dashCaps, dashRunner, secAgo } from '../../common/test-helpers/fleet-dashboard';
import type { InteractionCheck } from '../common/protocol';
import { latestOnlineCore, runnerUnhealthyItems } from './attention-runners';
import type { DashboardRunnerRow } from './dashboard.types';

const run = (
  runners: DashboardRunnerRow[],
  held = new Map<string, number>(),
  blocked = new Set<string>(),
  ignored = new Map<string, { count: number; oldest: Date }>(),
) => runnerUnhealthyItems(runners, held, blocked, DASH_NOW, DASH_THRESHOLDS, ignored);
const nax = (version: string) => dashCaps({ nax: { version, protocols: ['native'] } });

describe('runner_unhealthy (S2b (c) §2.4)', () => {
  it('raises nothing for a healthy runner or a disabled one', () => {
    expect(run([dashRunner(), dashRunner({ id: 'r2', enabled: false, lastSeenAt: secAgo(5000) })])).toEqual([]);
  });

  it('still reports a disabled runner that went offline holding jobs (nothing else would surface them)', () => {
    const disabled = dashRunner({ enabled: false, lastSeenAt: secAgo(91), capabilities: dashCaps({ nax: { version: '0.1.0', protocols: ['native'] } }) });
    expect(run([disabled, dashRunner({ id: 'r9', capabilities: nax('0.83.3') })], new Map([['r1', 2]]))).toEqual([
      expect.objectContaining({ subjectId: 'r1', severity: 'error', conditions: [{ type: 'offline', jobsHeld: 2 }] }),
    ]);
    expect(run([disabled], new Map())).toEqual([]);
  });

  it('warns on an offline runner and errors when it still holds jobs', () => {
    const offline = dashRunner({ lastSeenAt: secAgo(91) });
    expect(run([offline])).toEqual([{
      key: 'runner_unhealthy:r1', kind: 'runner_unhealthy', severity: 'warning', subjectType: 'runner', subjectId: 'r1', subjectName: 'wk-mac',
      projectSlug: null, since: secAgo(91).toISOString(), conditions: [{ type: 'offline', jobsHeld: 0 }],
    }]);
    expect(run([offline], new Map([['r1', 2]]))[0]).toMatchObject({ severity: 'error', conditions: [{ type: 'offline', jobsHeld: 2 }] });
  });

  it('reports missing and unavailable providers of its own profiles only', () => {
    const caps = dashCaps({
      profiles: { fast: { protocol: 'native', providers: ['deepseek', 'anthropic'], sandbox: false } },
      credentials: [
        { providerId: 'deepseek', available: false, stored: null, ambient: false },
        { providerId: 'openai', available: false, stored: null, ambient: false },
      ],
    });
    expect(run([dashRunner({ capabilities: caps })])[0]).toMatchObject({
      severity: 'warning', since: null,
      conditions: [{ type: 'credential', providerId: 'anthropic', why: 'missing' }, { type: 'credential', providerId: 'deepseek', why: 'unavailable' }],
    });
  });

  it('flags an expired api-key but never OAuth expiry', () => {
    const caps = dashCaps({
      profiles: {},
      credentials: [
        { providerId: 'k', available: true, stored: { kind: 'api-key', expired: true }, ambient: false },
        { providerId: 'o', available: true, stored: { kind: 'oauth', expires: '2026-01-01T00:00:00Z', expired: true }, ambient: false },
      ],
    });
    expect(run([dashRunner({ capabilities: caps })])[0].conditions).toEqual([{ type: 'credential', providerId: 'k', why: 'expired' }]);
  });

  it('raises nothing for a runner with no profiles and an unavailable credential', () => {
    const caps = dashCaps({ profiles: {}, credentials: [{ providerId: 'x', available: false, stored: null, ambient: false }] });
    expect(run([dashRunner({ capabilities: caps })])).toEqual([]);
  });

  it('escalates a credential problem to error when it blocks an unplaced job', () => {
    const caps = dashCaps({ credentials: [{ providerId: 'deepseek', available: false, stored: null, ambient: false }] });
    expect(run([dashRunner({ capabilities: caps })], new Map(), new Set(['r1']))[0].severity).toBe('error');
  });

  it('warns on a stale nax core version against the newest online runner', () => {
    const items = run([dashRunner({ id: 'a', name: 'a', capabilities: nax('0.83.10') }), dashRunner({ id: 'b', name: 'b', capabilities: nax('0.83.9') })]);
    expect(items).toEqual([expect.objectContaining({ subjectId: 'b', severity: 'warning', conditions: [{ type: 'stale_nax', version: '0.83.9', latest: '0.83.10' }] })]);
  });

  it('does not call a canary of the same core stale, ignores unparsable versions and offline runners for latest', () => {
    expect(run([dashRunner({ id: 'a', capabilities: nax('0.83.3') }), dashRunner({ id: 'b', capabilities: nax('0.83.3-canary.2') })])).toEqual([]);
    expect(run([dashRunner({ id: 'a', capabilities: nax('garbage') }), dashRunner({ id: 'b', capabilities: nax('0.1.0') })])).toEqual([]);
    expect(latestOnlineCore([dashRunner({ capabilities: nax('9.9.9'), lastSeenAt: secAgo(500) }), dashRunner({ id: 'b', capabilities: nax('0.1.0') })], DASH_NOW, 90))
      .toEqual([0, 1, 0]);
  });

  it('gives a runner with unreadable capabilities only the offline condition', () => {
    expect(run([dashRunner({ capabilities: null })])).toEqual([]);
    expect(run([dashRunner({ capabilities: null, lastSeenAt: secAgo(91) })])[0].conditions).toEqual([{ type: 'offline', jobsHeld: 0 }]);
  });

  it('warns on an OAuth credential expiring within the window, even when no profile names it (S3 §4.4)', () => {
    const soon = new Date(DASH_NOW.getTime() + 3 * 86_400_000).toISOString();
    const later = new Date(DASH_NOW.getTime() + 30 * 86_400_000).toISOString();
    const caps = dashCaps({
      profiles: {},
      credentials: [
        { providerId: 'claude', available: true, stored: { kind: 'oauth', expires: soon, expired: false }, ambient: false },
        { providerId: 'codex', available: true, stored: { kind: 'oauth', expires: later, expired: false }, ambient: false },
      ],
    });
    expect(run([dashRunner({ capabilities: caps })])).toEqual([
      expect.objectContaining({ severity: 'warning', conditions: [{ type: 'credential', providerId: 'claude', why: 'expiring' }] }),
    ]);
  });

  it('does not add expiring for a provider already reported, and expiring alone never escalates to error', () => {
    const soon = new Date(DASH_NOW.getTime() + 1 * 86_400_000).toISOString();
    const unavailable = dashCaps({
      credentials: [{ providerId: 'deepseek', available: false, stored: { kind: 'oauth', expires: soon, expired: false }, ambient: false }],
    });
    expect(run([dashRunner({ capabilities: unavailable })])[0].conditions).toEqual([{ type: 'credential', providerId: 'deepseek', why: 'unavailable' }]);
    const expiringOnly = dashCaps({
      credentials: [{ providerId: 'deepseek', available: true, stored: { kind: 'oauth', expires: soon, expired: false }, ambient: false }],
    });
    expect(run([dashRunner({ capabilities: expiringOnly })], new Map(), new Set(['r1']))[0]).toMatchObject({
      severity: 'warning', conditions: [{ type: 'credential', providerId: 'deepseek', why: 'expiring' }],
    });
  });

  it('honours the configured window', () => {
    const in10 = new Date(DASH_NOW.getTime() + 10 * 86_400_000).toISOString();
    const caps = dashCaps({ credentials: [{ providerId: 'deepseek', available: true, stored: { kind: 'oauth', expires: in10, expired: false }, ambient: false }] });
    expect(run([dashRunner({ capabilities: caps })])).toEqual([]);
    expect(runnerUnhealthyItems([dashRunner({ capabilities: caps })], new Map(), new Set(), DASH_NOW, { ...DASH_THRESHOLDS, credentialExpiryWarnDays: 14 }, new Map()))
      .toHaveLength(1);
  });

  describe('US-002: unresponsive (a runner that ignores a cancel)', () => {
    const ignoredBy = (count: number, oldest: Date) => new Map([['r1', { count, oldest }]]);

    it('AC-3: answers one error item whose only condition is unresponsive, since the oldest cancel', () => {
      const older = secAgo(1200);
      expect(run([dashRunner()], new Map(), new Set(), ignoredBy(2, older))).toEqual([{
        key: 'runner_unhealthy:r1', kind: 'runner_unhealthy', severity: 'error', subjectType: 'runner', subjectId: 'r1',
        subjectName: 'wk-mac', projectSlug: null, since: older.toISOString(),
        conditions: [{ type: 'unresponsive', ignoredCancels: 2 }],
      }]);
    });

    it('AC-4: puts unresponsive before a credential condition of the same runner', () => {
      const caps = dashCaps({
        profiles: { fast: { protocol: 'native', providers: ['anthropic'], sandbox: false } },
        credentials: [],
      });
      const items = run([dashRunner({ capabilities: caps })], new Map(), new Set(), ignoredBy(1, secAgo(900)));
      expect(items[0].conditions).toEqual([
        { type: 'unresponsive', ignoredCancels: 1 },
        { type: 'credential', providerId: 'anthropic', why: 'missing' },
      ]);
    });

    it('AC-5: answers no unresponsive condition for a runner that is offline', () => {
      const ignored = ignoredBy(1, secAgo(900));
      // The same ignored cancel is unresponsive on an online runner: online is what decides, not the map.
      expect(run([dashRunner()], new Map(), new Set(), ignored)).toEqual([expect.objectContaining({
        severity: 'error', conditions: [{ type: 'unresponsive', ignoredCancels: 1 }],
      })]);
      const items = run([dashRunner({ lastSeenAt: secAgo(91) })], new Map(), new Set(), ignored);
      expect(items[0].conditions).toEqual([{ type: 'offline', jobsHeld: 0 }]);
    });

    it('AC-6: answers nothing for a disabled online runner with an ignored cancel', () => {
      const ignored = ignoredBy(2, secAgo(1200));
      // An enabled online runner with the same cancels is reported, so enabled is what leaves the disabled one out.
      expect(run([dashRunner()], new Map(), new Set(), ignored)).toEqual([expect.objectContaining({
        severity: 'error', conditions: [{ type: 'unresponsive', ignoredCancels: 2 }],
      })]);
      expect(run([dashRunner({ enabled: false })], new Map(), new Set(), ignored)).toEqual([]);
    });
  });

  describe('#207: interaction', () => {
    const broken: InteractionCheck = { ok: false, plugin: 'telegram', code: 'TELEGRAM_NOT_CONFIGURED' };
    const profile = (interaction?: InteractionCheck) => ({ protocol: 'native' as const, providers: [], sandbox: false, ...(interaction ? { interaction } : {}) });

    it('reports the base config first, then failing profiles by name; ok and absent results are silent', () => {
      const caps = dashCaps({
        interaction: broken, credentials: [],
        profiles: { zeta: profile(broken), alpha: profile({ ok: false, plugin: null }), fine: profile({ ok: true, plugin: 'telegram' }), old: profile() },
      });
      expect(run([dashRunner({ capabilities: caps })])[0]?.conditions).toEqual([
        { type: 'interaction', plugin: 'telegram', code: 'TELEGRAM_NOT_CONFIGURED' },
        { type: 'interaction', profile: 'alpha' },
        { type: 'interaction', plugin: 'telegram', code: 'TELEGRAM_NOT_CONFIGURED', profile: 'zeta' },
      ]);
    });

    it('caps interaction conditions at 5, base config first', () => {
      const profiles = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`p${i}`, profile(broken)]));
      const conditions = run([dashRunner({ capabilities: dashCaps({ interaction: broken, credentials: [], profiles }) })])[0]?.conditions ?? [];
      expect(conditions).toHaveLength(5);
      expect(conditions[0]).toEqual({ type: 'interaction', plugin: 'telegram', code: 'TELEGRAM_NOT_CONFIGURED' });
      expect(conditions[4]).toMatchObject({ profile: 'p3' });
    });

    it('is a warning, and an error when the runner blocks a queued job', () => {
      const caps = dashCaps({ interaction: broken });
      expect(run([dashRunner({ capabilities: caps })])[0]?.severity).toBe('warning');
      expect(run([dashRunner({ capabilities: caps })], new Map(), new Set(['r1']))[0]?.severity).toBe('error');
    });

    it('reports nothing for a runner whose nax does not report interaction (older nax)', () => {
      expect(run([dashRunner()])).toEqual([]);
    });
  });
});

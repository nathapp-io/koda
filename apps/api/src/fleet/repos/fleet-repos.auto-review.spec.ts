import { NotFoundAppException } from '@nathapp/nestjs-common';
import { validateSync } from 'class-validator';
import { AutoReviewException } from './auto-review.exception';
import { FleetReposService } from './fleet-repos.service';
import { UpdateAutoReviewDto } from './dto/update-auto-review.dto';

describe('FleetReposService.configureAutoReview', () => {
  const row = (overrides: Record<string, unknown> = {}) => ({
    id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'repo', defaultBranch: 'main',
    githubInstallationId: 1n, createdById: 'u0', createdAt: new Date(0), autoReview: false,
    autoReviewProfiles: ['stored'], autoReviewMaxCostUsd: '3.2500', autoReviewEnabledById: null,
    autoReviewEnabledByType: null, autoReviewEnabledAt: null, ...overrides,
  });
  let repo: { lockById: ReturnType<typeof vi.fn>; updateAutoReview: ReturnType<typeof vi.fn> };
  let tx: { run: ReturnType<typeof vi.fn> };
  let audit: { record: ReturnType<typeof vi.fn> };
  let permissions: { canHoldKey: ReturnType<typeof vi.fn> };

  const service = () => new FleetReposService(
    repo as never, {} as never, {} as never, {} as never, {} as never,
    { gitlabBotName: 'koda-fleet' } as never, { record: vi.fn() } as never, tx as never,
    audit as never, permissions as never, { webPublicUrl: null } as never,
  );
  const principal = (actorType: 'user' | 'agent' = 'user') => ({ actorType, id: actorType === 'user' ? 'u1' : 'a1' }) as never;
  const configure = (enabled: boolean, extra: Partial<UpdateAutoReviewDto> = {}, actorType: 'user' | 'agent' = 'user') =>
    service().configureAutoReview(principal(actorType), 'r1', { enabled, ...extra } as UpdateAutoReviewDto);

  beforeEach(() => {
    repo = { lockById: vi.fn().mockResolvedValue(row()), updateAutoReview: vi.fn().mockImplementation(async (_id, patch) => row(patch)) };
    tx = { run: vi.fn((fn: () => Promise<unknown>) => fn()) };
    audit = { record: vi.fn() };
    permissions = { canHoldKey: vi.fn().mockResolvedValue(true) };
  });

  it('AC-1/AC-2 sets enabled settings and user attribution', async () => {
    await configure(true, { profiles: ['native-ds'], maxCostUsd: 2.5 });
    expect(repo.updateAutoReview).toHaveBeenCalledWith('r1', expect.objectContaining({ autoReview: true, autoReviewProfiles: ['native-ds'], autoReviewMaxCostUsd: '2.5', autoReviewEnabledById: 'u1', autoReviewEnabledByType: 'USER' }));
  });
  it('AC-3 attributes agent callers', async () => { await configure(true, {}, 'agent'); expect(repo.updateAutoReview).toHaveBeenCalledWith('r1', expect.objectContaining({ autoReviewEnabledById: 'a1', autoReviewEnabledByType: 'AGENT' })); });
  it('AC-4/AC-5 sets activation time once and preserves it on re-save', async () => {
    await configure(true); expect(repo.updateAutoReview.mock.calls[0][1].autoReviewEnabledAt).toBeInstanceOf(Date);
    const enabledAt = new Date('2026-11-01T00:00:00Z'); repo.lockById.mockResolvedValue(row({ autoReview: true, autoReviewEnabledAt: enabledAt }));
    await configure(true); expect(repo.updateAutoReview.mock.calls[1][1].autoReviewEnabledAt).toBe(enabledAt);
  });
  it('AC-6 keeps omitted fields when enabling', async () => { await configure(true); expect(repo.updateAutoReview).toHaveBeenCalledWith('r1', expect.not.objectContaining({ autoReviewProfiles: expect.anything(), autoReviewMaxCostUsd: expect.anything() })); });
  it('AC-7/AC-8 disables and preserves stored profiles/cost', async () => {
    await configure(false, { profiles: ['x'], maxCostUsd: 4 });
    expect(repo.updateAutoReview).toHaveBeenCalledWith('r1', expect.objectContaining({ autoReview: false, autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null }));
    expect(repo.updateAutoReview.mock.calls[0][1]).not.toHaveProperty('autoReviewProfiles');
  });
  it('AC-1: enables auto-review for GitLab with credentials and attributes principal id', async () => {
    repo.lockById.mockResolvedValue(row({ provider: 'gitlab', githubInstallationId: null, gitlabCredential: {} }));
    await configure(true);
    expect(repo.updateAutoReview).toHaveBeenCalledWith('r1', expect.objectContaining({ autoReview: true, autoReviewEnabledById: 'u1' }));
  });
  it('AC-2: refuses GitLab without credentials before update or audit', async () => {
    repo.lockById.mockResolvedValue(row({ provider: 'gitlab', githubInstallationId: null, gitlabCredential: null }));
    await expect(configure(true)).rejects.toMatchObject({ reason: 'gitlab credentials required', status: 422 });
    expect(repo.updateAutoReview).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });
  it('AC-3: refuses GitLab with no credential field', async () => {
    const { gitlabCredential: _ignored, ...gitlabRow } = row({ provider: 'gitlab', githubInstallationId: null, gitlabCredential: {} });
    repo.lockById.mockResolvedValue(gitlabRow);
    await expect(configure(true)).rejects.toMatchObject({ reason: 'gitlab credentials required' });
  });
  it('preserves GitHub installation refusal', async () => {
    repo.lockById.mockResolvedValue(row({ githubInstallationId: null }));
    await expect(configure(true)).rejects.toMatchObject({ reason: 'github app required', status: 422 });
  });
  it('AC-11/AC-12 rejects reserved profiles and duplicates', async () => {
    await expect(configure(true, { profiles: ['koda-job-x'] })).rejects.toMatchObject({ reason: 'profiles' });
    await expect(configure(true, { profiles: ['a', 'a'] })).rejects.toMatchObject({ reason: 'duplicate profile' });
  });
  it.each(['user', 'agent'] as const)('AC-13 requires dispatch permission for %s', async (actorType) => {
    permissions.canHoldKey.mockResolvedValue(false);
    await expect(configure(true, {}, actorType)).rejects.toMatchObject({ reason: 'caller cannot dispatch in this project' });
    expect(permissions.canHoldKey).toHaveBeenCalledWith({ type: actorType === 'user' ? 'USER' : 'AGENT', id: actorType === 'user' ? 'u1' : 'a1' }, 'fleet.job.dispatch', { projectId: 'p1' });
  });
  it('AC-14 404s an unknown repo with fleet.repos key', async () => {
    repo.lockById.mockResolvedValue(null);
    await expect(configure(true)).rejects.toMatchObject({ name: 'NotFoundAppException', prefix: 'fleet.repos' });
  });
  /**
   * B3: the row is read with the locking read, so a concurrent trigger change cannot land between the read
   * and the write this patch is derived from (the timing invariant is checked against the stored trigger).
   * The integration spec `fleet-repo-auto-review-route` proves the concurrency itself.
   */
  it('B3: derives the patch from the repo row’s locking read', async () => {
    await configure(true, { trigger: 'interval', intervalMinutes: 30 });
    expect(repo.lockById).toHaveBeenCalledWith('r1');
  });
  /**
   * US-002: the per-repo timing. A stored `autoReviewIntervalMinutes` is non-null only while the
   * stored `autoReviewTrigger` is `interval`, so the two fields are decided together: a trigger that
   * is not `interval` clears the minutes, and minutes that the resulting trigger cannot carry are a
   * 400 before anything is written.
   */
  describe('US-002 timing', () => {
    it('AC-7: stores interval with the body minutes', async () => {
      await configure(true, { trigger: 'interval', intervalMinutes: 30 });
      expect(repo.updateAutoReview).toHaveBeenCalledWith('r1', expect.objectContaining({
        autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 30,
      }));
    });

    it('AC-8: refuses minutes with an instant trigger before writing or auditing', async () => {
      await expect(configure(true, { trigger: 'instant', intervalMinutes: 30 }))
        .rejects.toMatchObject({ name: 'ValidationAppException', prefix: 'fleet.autoReviewTiming', httpStatus: 400 });
      expect(repo.updateAutoReview).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('AC-9: an instant trigger clears the stored minutes', async () => {
      repo.lockById.mockResolvedValue(row({ autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 30 }));
      await configure(true, { trigger: 'instant' });
      expect(repo.updateAutoReview).toHaveBeenCalledWith('r1', expect.objectContaining({
        autoReviewTrigger: 'instant', autoReviewIntervalMinutes: null,
      }));
    });

    it('AC-9: a null trigger follows the instance default and clears the stored minutes', async () => {
      repo.lockById.mockResolvedValue(row({ autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 30 }));
      await configure(true, { trigger: null });
      expect(repo.updateAutoReview).toHaveBeenCalledWith('r1', expect.objectContaining({
        autoReviewTrigger: null, autoReviewIntervalMinutes: null,
      }));
    });

    it('AC-10: a body without timing keeps the stored trigger', async () => {
      repo.lockById.mockResolvedValue(row({ autoReviewTrigger: 'instant' }));
      await configure(true);
      expect(repo.updateAutoReview.mock.calls[0][1]).not.toHaveProperty('autoReviewTrigger');
      expect(repo.updateAutoReview.mock.calls[0][1]).not.toHaveProperty('autoReviewIntervalMinutes');
    });

    it('AC-11: disabling keeps the stored trigger', async () => {
      repo.lockById.mockResolvedValue(row({ autoReviewTrigger: 'instant' }));
      await configure(false);
      expect(repo.updateAutoReview.mock.calls[0][1]).not.toHaveProperty('autoReviewTrigger');
      expect(repo.updateAutoReview.mock.calls[0][1]).not.toHaveProperty('autoReviewIntervalMinutes');
    });

    it('AC-11: disabling still applies a timing change the body names', async () => {
      repo.lockById.mockResolvedValue(row({ autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 30 }));
      await configure(false, { trigger: 'instant' });
      expect(repo.updateAutoReview).toHaveBeenCalledWith('r1', expect.objectContaining({
        autoReview: false, autoReviewTrigger: 'instant', autoReviewIntervalMinutes: null,
      }));
    });

    it('keeps the stored trigger and stores minutes when only minutes are given', async () => {
      repo.lockById.mockResolvedValue(row({ autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 5 }));
      await configure(true, { intervalMinutes: 120 });
      expect(repo.updateAutoReview).toHaveBeenCalledWith('r1', expect.objectContaining({
        autoReviewIntervalMinutes: 120,
      }));
      expect(repo.updateAutoReview.mock.calls[0][1]).not.toHaveProperty('autoReviewTrigger');
    });

    it('refuses minutes when the stored trigger is instant', async () => {
      repo.lockById.mockResolvedValue(row({ autoReviewTrigger: 'instant' }));
      await expect(configure(true, { intervalMinutes: 120 }))
        .rejects.toMatchObject({ name: 'ValidationAppException', prefix: 'fleet.autoReviewTiming' });
      expect(repo.updateAutoReview).not.toHaveBeenCalled();
    });

    it('refuses minutes when the body trigger is null', async () => {
      await expect(configure(true, { trigger: null, intervalMinutes: 120 }))
        .rejects.toMatchObject({ name: 'ValidationAppException', prefix: 'fleet.autoReviewTiming' });
    });

    it('clears the stored minutes when the body names null minutes', async () => {
      repo.lockById.mockResolvedValue(row({ autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 30 }));
      await configure(true, { intervalMinutes: null });
      expect(repo.updateAutoReview).toHaveBeenCalledWith('r1', expect.objectContaining({
        autoReviewIntervalMinutes: null,
      }));
    });
  });

  it('AC-15 records audit in the transaction containing update', async () => {
    const events: string[] = [];
    tx.run.mockImplementation(async (fn) => { events.push('begin'); const value = await fn(); events.push('end'); return value; });
    repo.updateAutoReview.mockImplementation(async () => { events.push('update'); return row({ autoReview: true }); });
    audit.record.mockImplementation(async () => { events.push('audit'); });
    await configure(true);
    expect(events).toEqual(['begin', 'update', 'audit', 'end']);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ key: 'fleet.repo.review.configure', resourceId: 'r1' }));
  });

  /**
   * US-009 (REVIEW-ENH-2): a bare `enabled` says nothing an auditor can use. The summary names the timing the
   * write asked for — the trigger and the interval it named — and `default` for either it left alone, so the
   * entry answers "reviewed instantly" or "every 30 minutes" without a second read.
   */
  describe('US-009 AC-8/AC-9: the enabled audit summary carries the timing', () => {
    const summary = () => audit.record.mock.calls[0][0].summary as string;

    it('AC-8: names the instant trigger and the default interval', async () => {
      await configure(true, { trigger: 'instant' });
      expect(summary()).toBe('enabled; trigger=instant; intervalMinutes=default');
    });

    it('AC-9: names the default trigger and the interval it stored', async () => {
      repo.lockById.mockResolvedValue(row({ autoReviewTrigger: 'interval' }));
      await configure(true, { intervalMinutes: 30 });
      expect(summary()).toBe('enabled; trigger=default; intervalMinutes=30');
    });

    it('names an interval trigger and its minutes', async () => {
      await configure(true, { trigger: 'interval', intervalMinutes: 15 });
      expect(summary()).toBe('enabled; trigger=interval; intervalMinutes=15');
    });

    it('answers the bare default timing when the write names none, and disabled stays disabled', async () => {
      await configure(true);
      expect(summary()).toBe('enabled; trigger=default; intervalMinutes=default');

      audit.record.mockClear();
      await configure(false);
      expect(summary()).toBe('disabled');
    });
  });
});

describe('UpdateAutoReviewDto validation', () => {
  const errors = (value: Partial<UpdateAutoReviewDto>) => validateSync(Object.assign(new UpdateAutoReviewDto(), { enabled: true, ...value }));
  it('accepts bounds and validates optional fields even when disabled', () => {
    expect(errors({ enabled: false, profiles: Array(8).fill('x'.repeat(64)), maxCostUsd: 10_000 })).toHaveLength(0);
    expect(errors({ enabled: false, profiles: Array(9).fill('x'), maxCostUsd: 1.00001 }).length).toBeGreaterThan(0);
    expect(errors({ enabled: true, maxCostUsd: 0.00001 }).length).toBeGreaterThan(0);
  });

  it('still accepts an update that omits both optional fields', () => {
    expect(errors({ enabled: true })).toHaveLength(0);
    expect(errors({ enabled: false })).toHaveLength(0);
  });

  /**
   * `@IsOptional()` skips validation for `null` too, and the service then spreads `null` as profiles
   * (`TypeError`) or stores the string `'null'` in the Decimal column instead of answering a 400. An
   * explicit `null` must fail validation whether the switch is being turned on or off.
   */
  it.each([true, false])('rejects an explicit null profiles when enabled is %s', (enabled) => {
    expect(errors({ enabled, profiles: null as never }).map((error) => error.property)).toEqual(['profiles']);
  });

  it.each([true, false])('rejects an explicit null maxCostUsd when enabled is %s', (enabled) => {
    expect(errors({ enabled, maxCostUsd: null as never }).map((error) => error.property)).toEqual(['maxCostUsd']);
  });

  /** US-002: the per-repo timing. `null` is a value here — follow the instance default — so it passes. */
  it('accepts both triggers and an explicit null trigger', () => {
    expect(errors({ trigger: 'interval' })).toHaveLength(0);
    expect(errors({ trigger: 'instant' })).toHaveLength(0);
    expect(errors({ trigger: null })).toHaveLength(0);
  });

  it.each(['sometimes', '', 'INTERVAL', 1])('rejects the trigger %o', (trigger) => {
    expect(errors({ trigger: trigger as never }).map((error) => error.property)).toEqual(['trigger']);
  });

  it('accepts minutes in range and an explicit null', () => {
    expect(errors({ intervalMinutes: 1 })).toHaveLength(0);
    expect(errors({ intervalMinutes: 1440 })).toHaveLength(0);
    expect(errors({ intervalMinutes: null })).toHaveLength(0);
  });

  it.each([0, 1441, 5.5, -1, '30'])('rejects the minutes %o', (intervalMinutes) => {
    expect(errors({ intervalMinutes: intervalMinutes as never }).map((error) => error.property)).toEqual(['intervalMinutes']);
  });
});

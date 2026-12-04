/**
 * US-002: the instance-wide review timing, behind `GET`/`PATCH /fleet/review-settings`.
 *
 * A missing row is the documented default (`interval` / 5) and a read never inserts one. The write
 * keeps every field the body omits, stores the merged value, records an audit entry inside the same
 * transaction, and answers the shape the read does — the web card replaces its whole settings object
 * with the save's answer.
 *
 * The repository is faked with the contract the Prisma adapter has: a patch names only the columns
 * it changes and the merge happens against the stored value, so a test can interleave two updates and
 * see whether either one loses the other's field (review finding F1).
 */
import type { IEmailConfig } from '../../config/email.config';
import type { IFleetConfig } from '../../config/fleet.config';
import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import type { FleetReviewSettingValue } from '../reviews/review-timing';
import { DEFAULT_FLEET_REVIEW_SETTING, type FleetReviewSettingPatch } from './domain/fleet-review-setting.domain';
import { FleetReviewSettingsService } from './fleet-review-settings.service';

describe('FleetReviewSettingsService', () => {
  let stored: FleetReviewSettingValue | null;
  let repo: { find: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  let tx: { run: ReturnType<typeof vi.fn> };
  let audit: { record: ReturnType<typeof vi.fn> };
  let fleet: Pick<IFleetConfig, 'githubAppWebhookSecret' | 'webhookPublicUrl'>;
  let email: Pick<IEmailConfig, 'webPublicUrl'>;

  const service = () => new FleetReviewSettingsService(repo as never, fleet as never, email as never, tx as never, audit as never);
  const principal = { id: 'a1' } as never;

  beforeEach(() => {
    stored = null;
    repo = {
      find: vi.fn(async () => stored),
      // The adapter's contract: only the named columns change, merged over the stored value.
      update: vi.fn(async (patch: FleetReviewSettingPatch) => {
        const base = stored ?? DEFAULT_FLEET_REVIEW_SETTING;
        stored = {
          trigger: patch.trigger ?? base.trigger,
          intervalMinutes: patch.intervalMinutes ?? base.intervalMinutes,
        };
        return stored;
      }),
    };
    tx = { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
    audit = { record: vi.fn(async () => undefined) };
    fleet = { githubAppWebhookSecret: null, webhookPublicUrl: null };
    email = { webPublicUrl: null };
  });

  /** AC-1: nothing was ever written, so every field is the documented default. */
  it('AC-1: answers interval / 5 and no webhook URL when no row was ever written', async () => {
    await expect(service().get()).resolves.toEqual({
      trigger: 'interval', intervalMinutes: 5,
      githubWebhookUrl: null, githubWebhookConfigured: false, webhookBaseUrl: null,
    });
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('answers the stored row', async () => {
    stored = { trigger: 'instant', intervalMinutes: 30 };

    await expect(service().get()).resolves.toMatchObject({ trigger: 'instant', intervalMinutes: 30 });
  });

  /** AC-2: the GitHub webhook URL is the instance base plus the route, when the base is configured. */
  it('AC-2: derives the GitHub webhook URL from the configured public base', async () => {
    fleet = { githubAppWebhookSecret: 'a'.repeat(32), webhookPublicUrl: 'https://hooks.example/api' };

    await expect(service().get()).resolves.toEqual({
      trigger: 'interval', intervalMinutes: 5,
      githubWebhookUrl: 'https://hooks.example/api/fleet/webhooks/github',
      githubWebhookConfigured: true,
      webhookBaseUrl: 'https://hooks.example/api',
    });
  });

  it('falls back to the web public URL plus /api for the instance base', async () => {
    email = { webPublicUrl: 'https://koda.example' };

    await expect(service().get()).resolves.toMatchObject({
      webhookBaseUrl: 'https://koda.example/api',
      githubWebhookUrl: 'https://koda.example/api/fleet/webhooks/github',
      // No GitHub App webhook secret is set, so the route would answer 404.
      githubWebhookConfigured: false,
    });
  });

  /** AC-3 (the write's half): an update stores the merged value and answers the get shape. */
  it('AC-3: stores an update of the trigger and keeps the omitted minutes', async () => {
    stored = { trigger: 'interval', intervalMinutes: 15 };

    await expect(service().update(principal, { trigger: 'instant' })).resolves.toEqual({
      trigger: 'instant', intervalMinutes: 15,
      githubWebhookUrl: null, githubWebhookConfigured: false, webhookBaseUrl: null,
    });
    // Only the field the body names is written: the minutes stay whatever the row holds.
    expect(repo.update).toHaveBeenCalledExactlyOnceWith({ trigger: 'instant' });
  });

  it('keeps the stored trigger when the body only names minutes', async () => {
    stored = { trigger: 'interval', intervalMinutes: 5 };

    await expect(service().update(principal, { intervalMinutes: 45 })).resolves.toMatchObject({
      trigger: 'interval', intervalMinutes: 45,
    });
    expect(repo.update).toHaveBeenCalledExactlyOnceWith({ intervalMinutes: 45 });
  });

  /**
   * F1: two partial updates that name different fields must both land. The write names only what the
   * body names, so neither update can overwrite the other's column with a value it read before the
   * other committed.
   */
  it('F1: two concurrent partial updates keep both fields', async () => {
    stored = { trigger: 'interval', intervalMinutes: 5 };

    await Promise.all([
      service().update(principal, { trigger: 'instant' }),
      service().update(principal, { intervalMinutes: 45 }),
    ]);

    expect(stored).toEqual({ trigger: 'instant', intervalMinutes: 45 });
  });

  it('writes the default-shaped row on the first write and names only the given field', async () => {
    await service().update(principal, { intervalMinutes: 10 });

    expect(repo.update).toHaveBeenCalledExactlyOnceWith({ intervalMinutes: 10 });
    expect(stored).toEqual({ trigger: 'interval', intervalMinutes: 10 });
  });

  /** AC-6 (the service's half): the audit entry names the setting row, inside the write's transaction. */
  it('AC-6: records the audit entry inside the transaction that writes the setting', async () => {
    const events: string[] = [];
    tx.run.mockImplementation(async (fn: () => Promise<unknown>) => { events.push('begin'); const value = await fn(); events.push('end'); return value; });
    repo.update.mockImplementation(async (patch: FleetReviewSettingPatch) => { events.push('write'); return { ...DEFAULT_FLEET_REVIEW_SETTING, ...patch }; });
    audit.record.mockImplementation(async () => { events.push('audit'); });

    await service().update(principal, { trigger: 'instant' });

    expect(events).toEqual(['begin', 'write', 'audit', 'end']);
    expect(audit.record).toHaveBeenCalledExactlyOnceWith({
      key: 'fleet.repo.review.configure',
      resourceType: 'fleet-review-setting',
      resourceId: 'default',
      projectId: null,
      summary: 'review timing: instant 5',
    });
  });
});

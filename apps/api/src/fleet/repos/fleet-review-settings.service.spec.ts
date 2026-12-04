/**
 * US-002: the instance-wide review timing, behind `GET`/`PATCH /fleet/review-settings`.
 *
 * A missing row is the documented default (`interval` / 5) and a read never inserts one. The write
 * keeps every field the body omits, stores the merged value, records an audit entry inside the same
 * transaction, and answers the shape the read does — the web card replaces its whole settings object
 * with the save's answer.
 */
import type { IEmailConfig } from '../../config/email.config';
import type { IFleetConfig } from '../../config/fleet.config';
import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import type { FleetReviewSettingValue } from '../reviews/review-timing';
import { FleetReviewSettingsService } from './fleet-review-settings.service';

describe('FleetReviewSettingsService', () => {
  let stored: FleetReviewSettingValue | null;
  let repo: { find: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> };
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
      write: vi.fn(async (value: FleetReviewSettingValue) => {
        stored = value;
        return value;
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
    expect(repo.write).not.toHaveBeenCalled();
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
    expect(repo.write).toHaveBeenCalledExactlyOnceWith({ trigger: 'instant', intervalMinutes: 15 });
  });

  it('keeps the stored trigger when the body only names minutes', async () => {
    stored = { trigger: 'interval', intervalMinutes: 5 };

    await expect(service().update(principal, { intervalMinutes: 45 })).resolves.toMatchObject({
      trigger: 'interval', intervalMinutes: 45,
    });
  });

  it('writes the default as the stored row when nothing had been written yet', async () => {
    await service().update(principal, { intervalMinutes: 10 });

    expect(repo.write).toHaveBeenCalledExactlyOnceWith({ trigger: 'interval', intervalMinutes: 10 });
  });

  /** AC-6 (the service's half): the audit entry names the setting row, inside the write's transaction. */
  it('AC-6: records the audit entry inside the transaction that writes the setting', async () => {
    const events: string[] = [];
    tx.run.mockImplementation(async (fn: () => Promise<unknown>) => { events.push('begin'); const value = await fn(); events.push('end'); return value; });
    repo.write.mockImplementation(async (value: FleetReviewSettingValue) => { events.push('write'); return value; });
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

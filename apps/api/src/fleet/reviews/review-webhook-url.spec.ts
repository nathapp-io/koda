import { fleetWebhookBaseUrl } from './review-webhook-url';

describe('fleetWebhookBaseUrl', () => {
  it('AC-11: prefers the configured webhook public base URL', () => {
    expect(fleetWebhookBaseUrl({ webhookPublicUrl: 'https://hooks.example/api' }, { webPublicUrl: 'https://koda.example' })).toBe('https://hooks.example/api');
  });

  it('AC-12: appends the API prefix to the configured web URL fallback', () => {
    expect(fleetWebhookBaseUrl({ webhookPublicUrl: null }, { webPublicUrl: 'https://koda.example' })).toBe('https://koda.example/api');
  });

  it('AC-13: returns null when neither public URL is configured', () => {
    expect(fleetWebhookBaseUrl({ webhookPublicUrl: null }, { webPublicUrl: null })).toBeNull();
  });
});

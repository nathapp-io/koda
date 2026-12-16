import { client } from '../generated/client.gen';
import { configureApiClient } from './api-client';

it('clears the previous authorization when switching to a public host', () => {
  configureApiClient('https://first.invalid', 'test-key');
  expect(new Headers(client.getConfig().headers as HeadersInit).get('Authorization')).toBe('Bearer test-key');
  configureApiClient('https://second.invalid');
  expect(new Headers(client.getConfig().headers as HeadersInit).has('Authorization')).toBe(false);
});

/**
 * auth-sessions US-001 — the client facts a session records, without a database.
 *
 * `SessionClient` is the raw counterpart of `RefreshClient` (auth-passwords US-005): a refresh only needs
 * a User-Agent *hash* to bind a lost-response recovery, while a session list has to *show* the device, so
 * the sign-in keeps the header itself (bounded) and the address the trusted-proxy resolver reports.
 */
import { configureTrustProxy, resetTrustProxyConfig } from '@nathapp/nestjs-common';
import { TRUSTED_PROXIES } from '../../common/trusted-proxies';
import { SESSION_USER_AGENT_MAX, sessionClientFrom, type RefreshRequestLike } from './refresh-client';

/** The shape Fastify hands a handler: headers, and the socket whose peer `getClientIp` falls back to. */
const request = (
  headers: Record<string, string | string[] | undefined>,
  peer?: string,
): RefreshRequestLike => ({
  headers,
  socket: peer === undefined ? undefined : { remoteAddress: peer },
});

describe('sessionClientFrom', () => {
  afterEach(() => {
    // The trust-proxy configuration is process-wide module state; leave the package default behind.
    resetTrustProxyConfig();
  });

  it('AC-1: keeps the User-Agent the request presented', () => {
    const client = sessionClientFrom(request({ 'user-agent': 'Mozilla/5.0 Test' }, '203.0.113.7'));

    expect(client.userAgent).toBe('Mozilla/5.0 Test');
  });

  it('AC-2: keeps the address the request presented', () => {
    const client = sessionClientFrom(request({ 'user-agent': 'Mozilla/5.0 Test' }, '203.0.113.7'));

    expect(client.ip).toBe('203.0.113.7');
  });

  it('AC-3: takes the first value of a repeated User-Agent header', () => {
    const client = sessionClientFrom(request({ 'user-agent': ['first-agent', 'second-agent'] }, '203.0.113.7'));

    expect(client.userAgent).toBe('first-agent');
  });

  it('AC-4: keeps the first 512 characters of a longer User-Agent', () => {
    const long = 'a'.repeat(600);

    const client = sessionClientFrom(request({ 'user-agent': long }, '203.0.113.7'));

    expect(client.userAgent).toBe(long.slice(0, 512));
    expect(client.userAgent).toHaveLength(512);
  });

  it('AC-5: the User-Agent bound is 512 characters', () => {
    expect(SESSION_USER_AGENT_MAX).toBe(512);
  });

  it('AC-6: answers nulls when the request carries neither a User-Agent nor a socket', () => {
    expect(sessionClientFrom(request({}))).toEqual({ userAgent: null, ip: null });
  });

  it('AC-7: maps an empty User-Agent to null', () => {
    expect(sessionClientFrom(request({ 'user-agent': '' }, '203.0.113.7')).userAgent).toBeNull();
  });

  it('#470: records the forwarded address of a trusted proxy, never the proxy itself', () => {
    configureTrustProxy({ enabled: true, trustedProxies: TRUSTED_PROXIES });

    const client = sessionClientFrom(request({
      'user-agent': 'UA-1',
      'x-forwarded-for': '203.0.113.7',
    }, '172.25.0.6'));

    expect(client.ip).toBe('203.0.113.7');
  });
});

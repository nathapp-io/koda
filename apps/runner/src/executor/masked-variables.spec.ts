import { describe, expect, test } from 'bun:test';
import { maskOverlay, withheldNotice, withheldReason } from './masked-variables';

const caps = { naxVersion: '0.96.22', providerVault: true };
const facts = { transport: 'native', allowedDomains: ['registry.npmjs.org'], hasOwnMasks: false };

describe('withheldReason', () => {
  test.each([
    [caps, facts, null],
    [{ ...caps, naxVersion: '0.96.21' }, facts, 'nax_version'],
    [{ ...caps, providerVault: false }, facts, 'no_helper'],
    [caps, { ...facts, transport: 'acp' }, 'external_agent'],
    [caps, { ...facts, allowedDomains: undefined }, 'open_network'],
    [caps, { ...facts, allowedDomains: [] }, null],
    [caps, { ...facts, hasOwnMasks: true }, 'repository_masks'],
  ] as const)('%j with %j is %s', (c, f, reason) => expect(withheldReason(c, f)).toBe(reason));

  test.each([
    ['0.96.9', 'nax_version'],
    ['0.96.22-canary.1', 'nax_version'],
    ['0.95.99', 'nax_version'],
    ['not a version', 'nax_version'],
    ['0.96.23-canary.1', null],
    ['0.96.100', null],
    ['0.97.0', null],
    ['1.0.0', null],
    ['v0.96.22+build.4', null],
  ] as const)('nax %s is %s', (naxVersion, reason) => expect(withheldReason({ ...caps, naxVersion }, facts)).toBe(reason));

  test('the first reason in order is the one given', () => {
    const all = { transport: 'acp', allowedDomains: undefined, hasOwnMasks: true };
    expect(withheldReason({ naxVersion: '0.90.0', providerVault: false }, all)).toBe('nax_version');
    expect(withheldReason({ naxVersion: '0.96.22', providerVault: false }, all)).toBe('no_helper');
    expect(withheldReason(caps, all)).toBe('external_agent');
    expect(withheldReason(caps, { ...all, transport: 'native' })).toBe('open_network');
  });
});

test('the overlay keeps the repository hosts and adds each new one once', () => {
  const masked = [{ name: 'A_KEY', hosts: ['api.example.com'] }, { name: 'B_KEY', hosts: ['api.example.com', 'registry.npmjs.org'] }];
  expect(maskOverlay(masked, ['registry.npmjs.org'])).toEqual({
    allowedDomains: ['registry.npmjs.org', 'api.example.com'],
    maskedEnv: [{ name: 'A_KEY', injectHosts: ['api.example.com'] }, { name: 'B_KEY', injectHosts: ['api.example.com', 'registry.npmjs.org'] }],
  });
});

test('the notice names the reason and the variables, sorted', () => {
  expect(withheldNotice('open_network', ['B_KEY', 'A_KEY'])).toBe('masked variables withheld: open_network (A_KEY, B_KEY)');
});

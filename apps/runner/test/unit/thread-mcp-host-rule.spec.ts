import { describe, expect, test } from 'bun:test';
import { MAX_MCP_HOSTS, matchesMcpHost, normalizeMcpHostEntry } from '../../src/thread/mcp/mcp-host-rule';

/**
 * thread-mcp US-010 — the runner's own copy of the instance MCP host allowlist rule.
 *
 * The runner cannot import `apps/api`, so the rule is implemented twice and the two copies are kept in
 * step by the same vectors: every case `apps/api/src/projects/mcp/mcp-host-rule.spec.ts` asserts is
 * asserted here too, and AC-3 is exactly the API's three matching vectors. A change to one copy without
 * the same change to the other fails one of the two suites.
 */

describe('matchesMcpHost — the API vectors (AC-3)', () => {
  test('AC-3 an entry naming the https default port matches a URL that names none', () => {
    expect(matchesMcpHost(new URL('https://mcp.lan/x'), ['mcp.lan:443'])).toBe(true);
  });

  test('AC-3 an entry naming another port does not match', () => {
    expect(matchesMcpHost(new URL('http://mcp.lan:9090/x'), ['mcp.lan:8080'])).toBe(false);
  });

  test('AC-3 a bracketed IPv6 entry matches the same host and port', () => {
    expect(matchesMcpHost(new URL('http://[fd00::5]:8443/x'), ['[fd00::5]:8443'])).toBe(true);
  });
});

describe('matchesMcpHost — parity with the API copy', () => {
  test('matches the http default port for an entry naming port 80', () => {
    expect(matchesMcpHost(new URL('http://mcp.lan/x'), ['mcp.lan:80'])).toBe(true);
  });

  test('does not match a different default port', () => {
    expect(matchesMcpHost(new URL('https://mcp.lan/x'), ['mcp.lan:80'])).toBe(false);
  });

  test('an entry without a port matches the host on any port', () => {
    expect(matchesMcpHost(new URL('http://mcp.lan:9090/x'), ['mcp.lan'])).toBe(true);
    expect(matchesMcpHost(new URL('https://mcp.lan/x'), ['mcp.lan'])).toBe(true);
  });

  test('an IPv6 entry without a port matches the host on any port', () => {
    expect(matchesMcpHost(new URL('http://[fd00::5]:8443/x'), ['[fd00::5]'])).toBe(true);
  });

  test('does not match another host', () => {
    expect(matchesMcpHost(new URL('https://other.lan/x'), ['mcp.lan'])).toBe(false);
  });

  test('matches any of several entries', () => {
    expect(matchesMcpHost(new URL('https://10.0.0.5/x'), ['mcp.lan', '10.0.0.5:443'])).toBe(true);
  });

  test('an empty allowlist matches nothing', () => {
    expect(matchesMcpHost(new URL('https://mcp.lan/x'), [])).toBe(false);
  });

  test('normalizes the entry it compares against', () => {
    expect(matchesMcpHost(new URL('https://mcp.lan/x'), ['MCP.lan:443'])).toBe(true);
  });

  test('ignores an entry that is not a valid one', () => {
    expect(matchesMcpHost(new URL('https://mcp.lan/x'), ['https://mcp.lan'])).toBe(false);
  });

  test('never matches a URL whose scheme has no default port and names none', () => {
    expect(matchesMcpHost(new URL('ws://mcp.lan/x'), ['mcp.lan:80'])).toBe(false);
    expect(matchesMcpHost(new URL('ws://mcp.lan/x'), ['mcp.lan'])).toBe(true);
  });
});

describe('normalizeMcpHostEntry — parity with the API copy', () => {
  test('lowercases a DNS name and keeps its port', () => {
    expect(normalizeMcpHostEntry('MCP.lan:8080')).toBe('mcp.lan:8080');
  });

  test('keeps an IPv4 literal as written', () => {
    expect(normalizeMcpHostEntry('10.0.0.5')).toBe('10.0.0.5');
  });

  test('compresses a bracketed IPv6 literal and keeps its port', () => {
    expect(normalizeMcpHostEntry('[FD00:0::5]:8443')).toBe('[fd00::5]:8443');
  });

  test('normalizes a bracketed IPv6 literal with no port', () => {
    expect(normalizeMcpHostEntry('[FD00:0::5]')).toBe('[fd00::5]');
  });

  test('normalizes a name with no port to itself', () => {
    expect(normalizeMcpHostEntry('mcp.lan')).toBe('mcp.lan');
  });

  test('refuses an entry carrying a scheme', () => {
    expect(normalizeMcpHostEntry('https://mcp.lan')).toBeNull();
  });

  test('refuses an entry carrying a path', () => {
    expect(normalizeMcpHostEntry('mcp.lan/x')).toBeNull();
  });

  test('refuses an unbracketed IPv6 literal', () => {
    expect(normalizeMcpHostEntry('fd00::5')).toBeNull();
  });

  test('refuses a port above 65535', () => {
    expect(normalizeMcpHostEntry('mcp.lan:70000')).toBeNull();
  });

  test('refuses port 0 and an empty port', () => {
    expect(normalizeMcpHostEntry('mcp.lan:0')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.lan:')).toBeNull();
  });

  test('refuses user info, a query and a fragment', () => {
    expect(normalizeMcpHostEntry('user@mcp.lan')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.lan?x=1')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.lan#anchor')).toBeNull();
  });

  test('refuses an empty entry and one with surrounding whitespace', () => {
    expect(normalizeMcpHostEntry('')).toBeNull();
    expect(normalizeMcpHostEntry(' mcp.lan')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.lan ')).toBeNull();
  });

  test('refuses a value that is not a host', () => {
    expect(normalizeMcpHostEntry('mcp lan')).toBeNull();
    expect(normalizeMcpHostEntry('-mcp.lan')).toBeNull();
    expect(normalizeMcpHostEntry('[mcp.lan]')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.lan:80:90')).toBeNull();
  });

  // Review B10: the same vectors as the API copy — a host is non-empty labels, and no label starts or ends with a
  // hyphen. Both of these parse as URLs, so the URL parser is not what refuses them.
  test('refuses a name with an empty label', () => {
    expect(normalizeMcpHostEntry('mcp..lan')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.lan.')).toBeNull();
    expect(normalizeMcpHostEntry('.mcp.lan')).toBeNull();
    expect(normalizeMcpHostEntry('mcp..lan:8080')).toBeNull();
  });

  test('refuses a label that starts or ends with a hyphen', () => {
    expect(normalizeMcpHostEntry('mcp.-lan')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.lan-')).toBeNull();
    expect(normalizeMcpHostEntry('mcp-.lan')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.-lan:8080')).toBeNull();
  });

  test('refuses a label longer than 63 characters', () => {
    expect(normalizeMcpHostEntry(`${'a'.repeat(64)}.lan`)).toBeNull();
    expect(normalizeMcpHostEntry(`${'a'.repeat(63)}.lan`)).toBe(`${'a'.repeat(63)}.lan`);
  });

  test('keeps a name whose hyphens are inside its labels', () => {
    expect(normalizeMcpHostEntry('mcp-lab.lan:8080')).toBe('mcp-lab.lan:8080');
    expect(normalizeMcpHostEntry('a-b.c-d.example')).toBe('a-b.c-d.example');
  });

  test('keeps the largest allowlist entry the grammar allows', () => {
    expect(normalizeMcpHostEntry('[ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]:65535'))
      .toBe('[ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]:65535');
  });
});

describe('MAX_MCP_HOSTS', () => {
  test('is the allowlist size the spec fixes', () => {
    expect(MAX_MCP_HOSTS).toBe(50);
  });
});

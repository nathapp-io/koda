import { describe, expect, it } from 'vitest';
import { MAX_MCP_HOSTS, matchesMcpHost, normalizeMcpHostEntry } from './mcp-host-rule';

/**
 * thread-mcp US-002 — the instance MCP host allowlist's grammar and matching rule.
 *
 * Pure functions, so no database and no Nest: every vector is a string in and a value out. The same
 * vectors are used for the runner's copy of this rule (US-010), so a change here without the same
 * change there is a divergence the two suites catch.
 */

describe('normalizeMcpHostEntry', () => {
  it('AC-2: lowercases a DNS name and keeps its port', () => {
    expect(normalizeMcpHostEntry('MCP.lan:8080')).toBe('mcp.lan:8080');
  });

  it('AC-2: keeps an IPv4 literal as written', () => {
    expect(normalizeMcpHostEntry('10.0.0.5')).toBe('10.0.0.5');
  });

  it('AC-2: compresses a bracketed IPv6 literal and keeps its port', () => {
    expect(normalizeMcpHostEntry('[FD00:0::5]:8443')).toBe('[fd00::5]:8443');
  });

  it('normalizes a bracketed IPv6 literal with no port', () => {
    expect(normalizeMcpHostEntry('[FD00:0::5]')).toBe('[fd00::5]');
  });

  it('normalizes a name with no port to itself', () => {
    expect(normalizeMcpHostEntry('mcp.lan')).toBe('mcp.lan');
  });

  it('AC-4: refuses an entry carrying a scheme', () => {
    expect(normalizeMcpHostEntry('https://mcp.lan')).toBeNull();
  });

  it('AC-5: refuses an entry carrying a path', () => {
    expect(normalizeMcpHostEntry('mcp.lan/x')).toBeNull();
  });

  it('AC-6: refuses an unbracketed IPv6 literal', () => {
    expect(normalizeMcpHostEntry('fd00::5')).toBeNull();
  });

  it('AC-7: refuses a port above 65535', () => {
    expect(normalizeMcpHostEntry('mcp.lan:70000')).toBeNull();
  });

  it('refuses port 0 and an empty port', () => {
    expect(normalizeMcpHostEntry('mcp.lan:0')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.lan:')).toBeNull();
  });

  it('refuses user info, a query and a fragment', () => {
    expect(normalizeMcpHostEntry('user@mcp.lan')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.lan?x=1')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.lan#anchor')).toBeNull();
  });

  it('refuses an empty entry and one with surrounding whitespace', () => {
    expect(normalizeMcpHostEntry('')).toBeNull();
    expect(normalizeMcpHostEntry(' mcp.lan')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.lan ')).toBeNull();
  });

  it('refuses a value that is not a host', () => {
    expect(normalizeMcpHostEntry('mcp lan')).toBeNull();
    expect(normalizeMcpHostEntry('-mcp.lan')).toBeNull();
    expect(normalizeMcpHostEntry('[mcp.lan]')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.lan:80:90')).toBeNull();
  });

  // Review B10: a host is a sequence of non-empty labels, and no label starts or ends with a hyphen. Both of
  // these parse as URLs, so the URL parser below is not what refuses them.
  it('B10: refuses a name with an empty label', () => {
    expect(normalizeMcpHostEntry('mcp..lan')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.lan.')).toBeNull();
    expect(normalizeMcpHostEntry('.mcp.lan')).toBeNull();
    expect(normalizeMcpHostEntry('mcp..lan:8080')).toBeNull();
  });

  it('B10: refuses a label that starts or ends with a hyphen', () => {
    expect(normalizeMcpHostEntry('mcp.-lan')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.lan-')).toBeNull();
    expect(normalizeMcpHostEntry('mcp-.lan')).toBeNull();
    expect(normalizeMcpHostEntry('mcp.-lan:8080')).toBeNull();
  });

  it('B10: refuses a label longer than 63 characters', () => {
    expect(normalizeMcpHostEntry(`${'a'.repeat(64)}.lan`)).toBeNull();
    expect(normalizeMcpHostEntry(`${'a'.repeat(63)}.lan`)).toBe(`${'a'.repeat(63)}.lan`);
  });

  it('B10: keeps a name whose hyphens are inside its labels', () => {
    expect(normalizeMcpHostEntry('mcp-lab.lan:8080')).toBe('mcp-lab.lan:8080');
    expect(normalizeMcpHostEntry('a-b.c-d.example')).toBe('a-b.c-d.example');
  });

  it('keeps the largest allowlist entry the grammar allows', () => {
    expect(normalizeMcpHostEntry('[ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]:65535'))
      .toBe('[ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]:65535');
  });
});

describe('matchesMcpHost', () => {
  it('AC-13: an entry with the https default port matches the URL without an explicit port', () => {
    expect(matchesMcpHost(new URL('https://mcp.lan/x'), ['mcp.lan:443'])).toBe(true);
  });

  it('AC-14: an entry with another port does not match', () => {
    expect(matchesMcpHost(new URL('http://mcp.lan:9090/x'), ['mcp.lan:8080'])).toBe(false);
  });

  it('AC-15: a bracketed IPv6 entry with a port matches the same host and port', () => {
    expect(matchesMcpHost(new URL('http://[fd00::5]:8443/x'), ['[fd00::5]:8443'])).toBe(true);
  });

  it('matches the http default port for an entry naming port 80', () => {
    expect(matchesMcpHost(new URL('http://mcp.lan/x'), ['mcp.lan:80'])).toBe(true);
  });

  it('does not match a different default port', () => {
    expect(matchesMcpHost(new URL('https://mcp.lan/x'), ['mcp.lan:80'])).toBe(false);
  });

  it('an entry without a port matches the host on any port', () => {
    expect(matchesMcpHost(new URL('http://mcp.lan:9090/x'), ['mcp.lan'])).toBe(true);
    expect(matchesMcpHost(new URL('https://mcp.lan/x'), ['mcp.lan'])).toBe(true);
  });

  it('an IPv6 entry without a port matches the host on any port', () => {
    expect(matchesMcpHost(new URL('http://[fd00::5]:8443/x'), ['[fd00::5]'])).toBe(true);
  });

  it('does not match another host', () => {
    expect(matchesMcpHost(new URL('https://other.lan/x'), ['mcp.lan'])).toBe(false);
  });

  it('matches any of several entries', () => {
    expect(matchesMcpHost(new URL('https://10.0.0.5/x'), ['mcp.lan', '10.0.0.5:443'])).toBe(true);
  });

  it('an empty allowlist matches nothing', () => {
    expect(matchesMcpHost(new URL('https://mcp.lan/x'), [])).toBe(false);
  });

  it('normalizes the entry it compares against', () => {
    expect(matchesMcpHost(new URL('https://mcp.lan/x'), ['MCP.lan:443'])).toBe(true);
  });

  it('ignores an entry that is not a valid one', () => {
    expect(matchesMcpHost(new URL('https://mcp.lan/x'), ['https://mcp.lan'])).toBe(false);
  });

  it('never matches a URL whose scheme has no default port and names none', () => {
    expect(matchesMcpHost(new URL('ws://mcp.lan/x'), ['mcp.lan:80'])).toBe(false);
    expect(matchesMcpHost(new URL('ws://mcp.lan/x'), ['mcp.lan'])).toBe(true);
  });
});

describe('MAX_MCP_HOSTS', () => {
  it('is the allowlist size the spec fixes', () => {
    expect(MAX_MCP_HOSTS).toBe(50);
  });
});

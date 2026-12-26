import { describe, expect, test } from 'bun:test';
import type { FleetCommandOut, ThreadAssign, ThreadMcpAssign } from '@nathapp/fleet-protocol';
import { assignFor } from '../../test/helpers/assign';
import { parseAssign } from './assign-parser';
import { cleanThreadMcp } from './assign-mcp';

const VALID = {
  servers: [{
    id: 'docs', url: 'https://mcp.example.com', headers: { 'x-api-key': 'secret' }, tokenHeader: null,
    tokenScheme: 'bearer', allowedTools: ['search'], timeoutMs: 5000, instructions: null,
    approvedTools: { search: 'a'.repeat(16) }, readOnlyTools: ['search'],
  }],
  privateHosts: ['mcp.internal'],
} satisfies ThreadMcpAssign;

describe('cleanThreadMcp (US-009)', () => {
  test('AC-1: keeps SSE transport on a valid server', () => {
    expect(cleanThreadMcp({ ...VALID, servers: [{ ...VALID.servers[0], transport: 'sse' }] })?.servers[0]).toHaveProperty('transport', 'sse');
  });
  test('AC-2: omits transport when it is absent', () => {
    expect(cleanThreadMcp(VALID)?.servers[0]).not.toHaveProperty('transport');
  });
  test("US-017 AC-2: keeps oauth auth when tokenHeader is null", () => {
    const server = { ...VALID.servers[0], auth: 'oauth', tokenHeader: null };
    expect(cleanThreadMcp({ ...VALID, servers: [server] })?.servers[0]).toMatchObject({ auth: 'oauth' });
  });
  test("US-017 AC-3: drops oauth auth when tokenHeader is non-null", () => {
    const server = { ...VALID.servers[0], auth: 'oauth', tokenHeader: 'X-Token' };
    expect(cleanThreadMcp({ ...VALID, servers: [server] })?.servers).toEqual([]);
  });
  test("US-017 AC-4: drops unsupported present auth values", () => {
    const server = { ...VALID.servers[0], auth: 'basic' };
    expect(cleanThreadMcp({ ...VALID, servers: [server] })?.servers).toEqual([]);
  });
  test('US-017 AC-5: leaves auth absent for static server entries', () => {
    const server = cleanThreadMcp(VALID)?.servers[0];
    expect(server).toBeDefined();
    expect(server).not.toHaveProperty('auth');
  });
  test('AC-3: omits HTTP transport to preserve the default', () => {
    expect(cleanThreadMcp({ ...VALID, servers: [{ ...VALID.servers[0], transport: 'http' }] })?.servers[0]).not.toHaveProperty('transport');
  });
  test('US-008 AC-5: drops an otherwise valid server with unsupported ws transport', () => {
    expect(cleanThreadMcp({ ...VALID, servers: [{ ...VALID.servers[0], transport: 'ws' }] })).toEqual({
      servers: [], privateHosts: VALID.privateHosts,
    });
  });
  test('AC-4: drops a server with an unsupported transport and keeps valid peers', () => {
    expect(cleanThreadMcp({ ...VALID, servers: [{ ...VALID.servers[0], id: 'invalid', transport: 'ws' }, VALID.servers[0]] })?.servers).toEqual(VALID.servers);
  });
  test('AC-2: drops servers with reserved double-underscore ids and keeps valid peers', () => {
    expect(cleanThreadMcp({ ...VALID, servers: [{ ...VALID.servers[0], id: 'bad__id' }, VALID.servers[0]] })?.servers).toEqual(VALID.servers);
  });
  test('AC-3: drops servers whose URL is not an absolute HTTP(S) URL', () => {
    expect(cleanThreadMcp({ ...VALID, servers: [{ ...VALID.servers[0], url: 'file:///tmp/mcp' }, VALID.servers[0]] })?.servers).toEqual(VALID.servers);
  });
  test("AC-4: drops servers with an unknown token scheme", () => {
    expect(cleanThreadMcp({ ...VALID, servers: [{ ...VALID.servers[0], tokenScheme: 'basic' }, VALID.servers[0]] })?.servers).toEqual(VALID.servers);
  });
  test('AC-5: replaces malformed privateHosts with an empty list', () => {
    expect(cleanThreadMcp({ ...VALID, privateHosts: ['ok', 1] })?.privateHosts).toEqual([]);
  });
  const withPins = (approvedTools: Record<string, string>) =>
    cleanThreadMcp({ ...VALID, servers: [{ ...VALID.servers[0], approvedTools }] })?.servers;
  test('keeps a server whose approvals mix 16 and 64 character pins', () => {
    const pins = { search: 'a'.repeat(16), fetch: 'b'.repeat(64) };
    expect(withPins(pins)?.[0]?.approvedTools).toEqual(pins);
  });
  test.each(['a'.repeat(15), 'a'.repeat(32), 'a'.repeat(65), 'A'.repeat(64)])('drops a server with the pin %s', (pin) => {
    expect(withPins({ search: pin })).toEqual([]);
  });
  // Review B6: a REPO thread's own HTTP servers are checked against this allowlist, so the block arrives with no
  // project server at all — an empty server list must not drop the hosts with it.
  test('B6: keeps an allowlist-only block whose server list is empty', () => {
    expect(cleanThreadMcp({ servers: [], privateHosts: ['mcp.lan:443'] })).toEqual({ servers: [], privateHosts: ['mcp.lan:443'] });
  });
});

const cmd = (payload: unknown): FleetCommandOut => ({ commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1, payload: payload as never });
const THREAD: ThreadAssign = {
  threadId: 't1', action: 'SESSION', feature: 'thread-t1', resume: false, instructions: '',
  backend: { kind: 'native' }, skills: [], initialMessage: { messageId: 'm1', text: 'hello' },
};

describe('parseAssign MCP (US-009)', () => {
  const payload = (thread: Record<string, unknown>) => ({ ...assignFor('THREAD', { feature: 'thread-t1', thread: { ...THREAD, ...thread } } as never) });
  test('AC-6: carries validated thread MCP on a THREAD assignment', () => {
    const parsed = parseAssign(cmd(payload({ mcp: VALID })));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.assign.thread?.mcp).toEqual(VALID);
  });
  test('AC-7: leaves mcp absent for a legacy THREAD assignment', () => {
    const parsed = parseAssign(cmd(payload({})));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.assign.thread).not.toHaveProperty('mcp');
  });
});

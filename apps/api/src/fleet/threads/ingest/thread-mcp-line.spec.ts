import { parseThreadLine, type McpStatusThreadLine } from './thread-line';

const HASH = '0123456789abcdef';
const AT = '2026-10-14T01:00:00.000Z';

/** The parsed line as an `mcp_status` line, or a failure naming what the parser answered instead. */
function asMcpStatus(parsed: ReturnType<typeof parseThreadLine>): McpStatusThreadLine {
  if (!('type' in parsed) || parsed.type !== 'mcp_status') {
    throw new Error(`expected an mcp_status line, got ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

/** A well-formed line: two servers, one of them dropped with a reason, and one withheld project tool. */
const validLine = () => ({
  type: 'mcp_status',
  at: AT,
  servers: [
    { id: 'docs', source: 'project', transport: 'http', state: 'attached' },
    { id: 'repo-docs', source: 'repo', transport: 'stdio', state: 'dropped', reason: 'not in the repository lock' },
  ],
  withheld: [
    { serverId: 'docs', source: 'project', name: 'search', reason: 'absent-from-lock', schemaHash: HASH, description: 'Search the docs' },
    { serverId: 'repo-docs', source: 'repo', name: 'read', reason: 'schema-changed', schemaHash: HASH, description: 'Read a file' },
  ],
});

const withheldEntry = (over: Record<string, unknown> = {}) => ({
  serverId: 'docs', source: 'project', name: 'search', reason: 'absent-from-lock', schemaHash: HASH, description: 'Search the docs', ...over,
});
const serverEntry = (over: Record<string, unknown> = {}) => ({
  id: 'docs', source: 'project', transport: 'http', state: 'attached', ...over,
});

describe('parseThreadLine mcp_status lines (US-008)', () => {
  it('US-008 AC-1: parses a valid mcp_status line and keeps its servers and withheld entries verbatim', () => {
    const line = validLine();
    const parsed = asMcpStatus(parseThreadLine(JSON.stringify(line)));

    expect({ servers: parsed.servers, withheld: parsed.withheld }).toEqual({ servers: line.servers, withheld: line.withheld });
  });

  it('US-008 AC-2: drops a withheld entry whose schemaHash is nothex and every other malformed entry, keeping the rest', () => {
    const parsed = asMcpStatus(parseThreadLine(JSON.stringify({
      type: 'mcp_status',
      at: AT,
      servers: [serverEntry()],
      withheld: [
        withheldEntry({ serverId: 'badhash', schemaHash: 'nothex' }),
        withheldEntry({ serverId: 'wrongtype', name: 42 }),
        withheldEntry({ serverId: 'noseource', source: 'global' }),
        withheldEntry({ serverId: 'good' }),
      ],
    })));

    expect(parsed.withheld.map(({ serverId }) => serverId)).toEqual(['good']);
  });

  it('US-008 AC-2: drops a server entry whose optional reason is present but not a string', () => {
    const parsed = asMcpStatus(parseThreadLine(JSON.stringify({
      type: 'mcp_status',
      at: AT,
      servers: [
        serverEntry({ id: 'bad-reason', state: 'dropped', reason: 42 }),
        serverEntry({ id: 'null-reason', state: 'dropped', reason: null }),
        serverEntry({ id: 'kept' }),
      ],
      withheld: [],
    })));

    expect(parsed.servers.map(({ id }) => id)).toEqual(['kept']);
  });

  it('US-008 AC-3: cuts a 600-character description to 500 characters', () => {
    const description = 'd'.repeat(600);
    const parsed = asMcpStatus(parseThreadLine(JSON.stringify({
      type: 'mcp_status', at: AT, servers: [], withheld: [withheldEntry({ description })],
    })));

    expect(parsed.withheld[0]?.description).toHaveLength(500);
    expect(parsed.withheld[0]?.description).toBe(description.slice(0, 500));
  });

  it('US-008 AC-4: keeps at most 200 withheld entries', () => {
    const withheld = Array.from({ length: 250 }, (_, index) => withheldEntry({ name: `tool${index}` }));
    const parsed = asMcpStatus(parseThreadLine(JSON.stringify({ type: 'mcp_status', at: AT, servers: [], withheld })));

    expect(parsed.withheld).toHaveLength(200);
    expect(parsed.withheld.map(({ name }) => name)).toEqual(withheld.slice(0, 200).map(({ name }) => name));
  });

  it('US-008 AC-5: keeps at most 50 servers entries', () => {
    const servers = Array.from({ length: 60 }, (_, index) => serverEntry({ id: `server${index}` }));
    const parsed = asMcpStatus(parseThreadLine(JSON.stringify({ type: 'mcp_status', at: AT, servers, withheld: [] })));

    expect(parsed.servers).toHaveLength(50);
    expect(parsed.servers.map(({ id }) => id)).toEqual(servers.slice(0, 50).map(({ id }) => id));
  });

  it('US-008: keeps withheldOmitted when it is a non-negative integer and drops it otherwise', () => {
    const kept = asMcpStatus(parseThreadLine(JSON.stringify({ type: 'mcp_status', at: AT, servers: [], withheld: [], withheldOmitted: 7 })));
    const negative = asMcpStatus(parseThreadLine(JSON.stringify({ type: 'mcp_status', at: AT, servers: [], withheld: [], withheldOmitted: -1 })));
    const fractional = asMcpStatus(parseThreadLine(JSON.stringify({ type: 'mcp_status', at: AT, servers: [], withheld: [], withheldOmitted: 1.5 })));

    expect(kept.withheldOmitted).toBe(7);
    expect(negative).not.toHaveProperty('withheldOmitted');
    expect(fractional).not.toHaveProperty('withheldOmitted');
  });

  it('US-008: keeps a valid at and drops one that is not a date', () => {
    expect(asMcpStatus(parseThreadLine(JSON.stringify({ type: 'mcp_status', at: AT, servers: [], withheld: [] }))).at).toBe(AT);
    expect(asMcpStatus(parseThreadLine(JSON.stringify({ type: 'mcp_status', at: 'garbage', servers: [], withheld: [] })))).not.toHaveProperty('at');
  });

  it('US-008: reads a missing or non-array servers/withheld as empty instead of failing the line', () => {
    expect(asMcpStatus(parseThreadLine(JSON.stringify({ type: 'mcp_status', at: AT })))).toMatchObject({ servers: [], withheld: [] });
    expect(asMcpStatus(parseThreadLine(JSON.stringify({ type: 'mcp_status', at: AT, servers: 'x', withheld: {} })))).toMatchObject({ servers: [], withheld: [] });
  });

  it('US-008: cuts a server id, a server reason and a withheld name to their field limits', () => {
    const parsed = asMcpStatus(parseThreadLine(JSON.stringify({
      type: 'mcp_status',
      at: AT,
      servers: [serverEntry({ id: 's'.repeat(200), state: 'dropped', reason: 'r'.repeat(400) })],
      withheld: [withheldEntry({ name: 'n'.repeat(200) })],
    })));

    expect(parsed.servers[0]?.id).toHaveLength(128);
    expect(parsed.servers[0]?.reason).toHaveLength(300);
    expect(parsed.withheld[0]?.name).toHaveLength(128);
  });

  it('US-008: drops a server entry with an unknown source, transport or state', () => {
    const parsed = asMcpStatus(parseThreadLine(JSON.stringify({
      type: 'mcp_status',
      at: AT,
      servers: [serverEntry({ source: 'global' }), serverEntry({ transport: 'sse' }), serverEntry({ state: 'pending' }), serverEntry({ id: 'kept' })],
      withheld: [],
    })));

    expect(parsed.servers.map(({ id }) => id)).toEqual(['kept']);
  });

  it('US-008: drops a withheld entry whose reason is not a lock reason, and keeps a well-formed one with a long description', () => {
    const parsed = asMcpStatus(parseThreadLine(JSON.stringify({
      type: 'mcp_status', at: AT, servers: [],
      withheld: [withheldEntry({ reason: 'schema-differs' }), withheldEntry({ serverId: 'docs', name: 'write' })],
    })));

    expect(parsed.withheld.map(({ name }) => name)).toEqual(['write']);
  });
});

import { parseThreadLine, type McpCatalogThreadLine, type McpStatusThreadLine } from './thread-line';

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
  it('AC-7: keeps signInRequired true on an MCP server entry', () => {
    const parsed = asMcpStatus(parseThreadLine(JSON.stringify({ type: 'mcp_status', servers: [serverEntry({ state: 'dropped', signInRequired: true })], withheld: [] })));
    expect(parsed.servers[0]).toMatchObject({ id: 'docs', signInRequired: true });
  });
  it("AC-8: drops an entry with malformed signInRequired and keeps other entries", () => {
    const parsed = asMcpStatus(parseThreadLine(JSON.stringify({ type: 'mcp_status', servers: [serverEntry({ id: 'bad', signInRequired: 'yes' }), serverEntry({ id: 'good' })], withheld: [] })));
    expect(parsed.servers.map(({ id }) => id)).toEqual(['good']);
  });
  it('AC-9: omits signInRequired when absent', () => {
    const parsed = asMcpStatus(parseThreadLine(JSON.stringify({ type: 'mcp_status', servers: [serverEntry()], withheld: [] })));
    expect(parsed.servers[0]).not.toHaveProperty('signInRequired');
  });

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

  it('keeps a withheld entry with a 64 character pin and drops one with 32', () => {
    const line = { type: 'mcp_status', servers: [], withheld: [
      withheldEntry({ name: 'new', schemaHash: 'b'.repeat(64) }), withheldEntry({ name: 'bad', schemaHash: 'b'.repeat(32) }),
    ] };
    expect(asMcpStatus(parseThreadLine(JSON.stringify(line))).withheld.map(({ name }) => name)).toEqual(['new']);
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
      servers: [serverEntry({ source: 'global' }), serverEntry({ transport: 'ws' }), serverEntry({ state: 'pending' }), serverEntry({ id: 'kept' })],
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

function asMcpCatalog(parsed: ReturnType<typeof parseThreadLine>): McpCatalogThreadLine {
  if (!('type' in parsed) || parsed.type !== 'mcp_catalog') throw new Error(`expected mcp_catalog, got ${JSON.stringify(parsed)}`);
  return parsed;
}

const resource = (over: Record<string, unknown> = {}) => ({ uri: 'docs://intro', name: 'Intro', ...over });
const promptArgument = (over: Record<string, unknown> = {}) => ({ name: 'path', required: true, ...over });
const prompt = (over: Record<string, unknown> = {}) => ({ name: 'review', arguments: [promptArgument()], ...over });
const catalogLine = (over: Record<string, unknown> = {}) => ({ type: 'mcp_catalog', at: AT, serverId: 'docs', resources: [resource()], prompts: [prompt()], ...over });

describe('parseThreadLine mcp_catalog lines (US-004)', () => {
  it('US-004 AC-1: accepts sse mcp_status transport', () => {
    const parsed = asMcpStatus(parseThreadLine(JSON.stringify({ type: 'mcp_status', servers: [serverEntry({ transport: 'sse' })], withheld: [] })));
    expect(parsed.servers[0]?.transport).toBe('sse');
  });

  it('US-004 AC-2: parses a valid catalog with resource and prompt exactly', () => {
    const line = catalogLine();
    expect(asMcpCatalog(parseThreadLine(JSON.stringify(line)))).toEqual(line);
  });

  it('US-004 AC-3: rejects a catalog without a string serverId', () => {
    expect(asMcpCatalog(parseThreadLine(JSON.stringify(catalogLine()))).serverId).toBe('docs');
    expect(parseThreadLine(JSON.stringify(catalogLine({ serverId: 42 })))).toEqual({ bad: true });
  });

  it('US-004 AC-4: caps resources at 200', () => {
    const resources = Array.from({ length: 250 }, (_, i) => resource({ uri: `docs://${i}` }));
    expect(asMcpCatalog(parseThreadLine(JSON.stringify(catalogLine({ resources })))).resources).toHaveLength(200);
  });

  it('US-004 AC-5: marks a catalog truncated when the resource cap removes rows', () => {
    const resources = Array.from({ length: 250 }, (_, i) => resource({ uri: `docs://${i}` }));
    expect(asMcpCatalog(parseThreadLine(JSON.stringify(catalogLine({ resources })))).truncated).toBe(true);
  });

  it('US-004 AC-6: caps prompts at 100', () => {
    const prompts = Array.from({ length: 120 }, (_, i) => prompt({ name: `prompt-${i}` }));
    expect(asMcpCatalog(parseThreadLine(JSON.stringify(catalogLine({ prompts })))).prompts).toHaveLength(100);
  });

  it('US-004 AC-7: caps prompt arguments at 16', () => {
    const args = Array.from({ length: 20 }, (_, i) => promptArgument({ name: `arg-${i}` }));
    expect(asMcpCatalog(parseThreadLine(JSON.stringify(catalogLine({ prompts: [prompt({ arguments: args })] })))).prompts[0]?.arguments).toHaveLength(16);
  });

  it('US-004 AC-8: cuts resource uri to 1024 characters', () => {
    expect(asMcpCatalog(parseThreadLine(JSON.stringify(catalogLine({ resources: [resource({ uri: 'u'.repeat(2000) })] })))).resources[0]?.uri).toHaveLength(1024);
  });

  it('US-004 AC-9: cuts prompt name to 128 characters', () => {
    expect(asMcpCatalog(parseThreadLine(JSON.stringify(catalogLine({ prompts: [prompt({ name: 'p'.repeat(200) })] })))).prompts[0]?.name).toHaveLength(128);
  });

  it('US-004 AC-10: cuts resource description to 300 characters', () => {
    expect(asMcpCatalog(parseThreadLine(JSON.stringify(catalogLine({ resources: [resource({ description: 'd'.repeat(500) })] })))).resources[0]?.description).toHaveLength(300);
  });

  it('US-004 AC-11: drops malformed resource rows while keeping later valid rows', () => {
    const parsed = asMcpCatalog(parseThreadLine(JSON.stringify(catalogLine({ resources: [resource({ uri: 'a' }), { name: 'missing uri' }, resource({ uri: 'c' })] }))));
    expect(parsed.resources.map(({ uri }) => uri)).toEqual(['a', 'c']);
  });

  it('US-004 AC-12: drops prompt arguments with a non-boolean required field', () => {
    const parsed = asMcpCatalog(parseThreadLine(JSON.stringify(catalogLine({ prompts: [prompt({ arguments: [promptArgument({ required: 'yes' })] })] }))));
    expect(parsed.prompts[0]?.arguments).toEqual([]);
  });

  it('drops prompt rows whose required arguments field is absent or not an array', () => {
    const parsed = asMcpCatalog(parseThreadLine(JSON.stringify(catalogLine({ prompts: [
      { name: 'missing-arguments' },
      { name: 'wrong-type-arguments', arguments: 'not-an-array' },
      prompt(),
    ] }))));
    expect(parsed.prompts.map(({ name }) => name)).toEqual(['review']);
  });
});

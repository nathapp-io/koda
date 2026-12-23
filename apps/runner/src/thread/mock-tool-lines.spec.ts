import { describe, expect, it } from 'bun:test';
import {
  isMockReadTool, isMockWriteTool, isUnidentifiedCall, mockToolFromInput, OMITTED_UNIDENTIFIED, redactMockToolInput,
  redactMockToolResult, TRUSTED_TOOL_NAMES, withheldResultMarker,
} from './mock-tool-lines';
import { buildProjectThreadTools, buildThreadTools } from './tools';
import type { ThreadToolContext } from './tools/types';

describe('mock tool lines', () => {
  it('recognises plain and prefixed mock tool names', () => {
    expect(isMockWriteTool('koda_publish_mock')).toBe(true);
    expect(isMockWriteTool('mcp__koda__koda_edit_mock')).toBe(true);
    expect(isMockWriteTool('koda_list_mocks')).toBe(false);
    expect(isMockWriteTool('my_koda_publish_mock')).toBe(false);
    expect(isMockReadTool('koda_get_mock')).toBe(true);
    expect(isMockReadTool('mcp__nax__koda_get_mock')).toBe(true);
    expect(isMockReadTool('koda_get_ticket')).toBe(false);
  });

  it.each([
    'koda_list_mock_comments', 'koda_reply_mock_comment',
  ])('treats %s as neither a mock write nor a mock read', (name) => {
    for (const written of [name, `mcp__nax__${name}`, `${name} (nax MCP Server)`]) {
      expect(isMockWriteTool(written)).toBe(false);
      expect(isMockReadTool(written)).toBe(false);
    }
  });

  it.each([
    '', 'mcp__koda__', 'Tool: nax/', 'nax.', 'mcp.nax.',
  ])('recognises a mock name written as %j before it', (prefix) => {
    expect(isMockWriteTool(`${prefix}koda_publish_mock`)).toBe(true);
    expect(isMockWriteTool(`${prefix}koda_edit_mock`)).toBe(true);
    expect(isMockReadTool(`${prefix}koda_get_mock`)).toBe(true);
    expect(isMockReadTool(`${prefix}koda_get_mock (nax MCP Server)`)).toBe(true);
    expect(isMockWriteTool(`${prefix}koda_publish_mock (nax MCP Server)`)).toBe(true);
  });

  it.each(['my_koda_publish_mock', 'koda_publish_mock_x', 'xkoda_publish_mock', 'koda_publish_mock2'])(
    'does not take %s for a mock tool', (name) => {
      expect(isMockWriteTool(name)).toBe(false);
    });

  it('trusts every tool the runner registers', () => {
    const ctx = { worktrees: {}, openWorktree: {} } as unknown as ThreadToolContext;
    const registered = [...buildThreadTools(ctx), ...buildProjectThreadTools(ctx)].map((tool) => tool.name);
    expect([...new Set(registered)].sort()).toEqual([...TRUSTED_TOOL_NAMES].sort());
  });

  it('keeps the first line of an unidentified result under its own marker', () => {
    expect(redactMockToolResult('first\nsecret', OMITTED_UNIDENTIFIED))
      .toBe('first\n[output omitted from the stream: the tool could not be identified]');
  });

  it('reduces a publish input to title, mockId, note and htmlBytes', () => {
    expect(redactMockToolInput('koda_publish_mock', { title: 'Inbox row', html: '<!doctype html>é', note: 'v1', extra: 1 }))
      .toEqual({ title: 'Inbox row', note: 'v1', htmlBytes: 17 });
  });

  it('cuts long publish strings and omits non-strings', () => {
    expect(redactMockToolInput('koda_publish_mock', { title: 'é'.repeat(300), mockId: 7, html: 5 }))
      .toEqual({ title: 'é'.repeat(200), htmlBytes: null });
  });

  it('reduces an edit input to counts', () => {
    expect(redactMockToolInput('koda_edit_mock', { mockId: 'm1', edits: [{ oldText: 'aé', newText: '' }, { oldText: 'b', newText: 'cc' }] }))
      .toEqual({ mockId: 'm1', edits: 2, editBytes: 6 });
    expect(redactMockToolInput('koda_edit_mock', { note: 'n', edits: 'nope' })).toEqual({ note: 'n', edits: null, editBytes: 0 });
  });

  it('returns the input of any tool but a mock write tool unchanged', () => {
    const other = { html: '<p>' };
    expect(redactMockToolInput('koda_get_ticket', other)).toBe(other);
    expect(redactMockToolInput('koda_get_mock', other)).toBe(other);
    const list = ['<p>'];
    expect(redactMockToolInput('koda_get_ticket', list)).toBe(list);
    expect(redactMockToolInput('koda_get_mock', '<p>')).toBe('<p>');
    expect(redactMockToolInput('koda_list_mocks', null)).toBeNull();
  });

  it.each(['koda_publish_mock', 'mcp__nax__koda_edit_mock'])('omits an input of %s that is not a plain object', (name) => {
    expect(redactMockToolInput(name, '<p>é')).toEqual({ omitted: true, inputBytes: 7 });
    expect(redactMockToolInput(name, ['<p>'])).toEqual({ omitted: true, inputBytes: 7 });
    expect(redactMockToolInput(name, null)).toEqual({ omitted: true, inputBytes: 4 });
    expect(redactMockToolInput(name, 12)).toEqual({ omitted: true, inputBytes: 2 });
    expect(redactMockToolInput(name, undefined)).toEqual({ omitted: true, inputBytes: null });
    expect(redactMockToolInput(name, 1n)).toEqual({ omitted: true, inputBytes: null });
  });

  it('keeps only the first line of a mock read result', () => {
    expect(redactMockToolResult('mock m1 v2: chars 0-5000 of 20000\n<<koda-data-ab>>\n<html>…'))
      .toBe('mock m1 v2: chars 0-5000 of 20000\n[mock content omitted from the stream]');
    expect(redactMockToolResult('x'.repeat(500))).toBe(`${'x'.repeat(300)}\n[mock content omitted from the stream]`);
  });

  it('keeps a mock read header that counts masked values', () => {
    expect(redactMockToolResult('mock m1 v2: chars 0-5000 of 20000, 2 masked\n<<koda-data-ab>>\n<html>'))
      .toBe('mock m1 v2: chars 0-5000 of 20000, 2 masked\n[mock content omitted from the stream]');
  });

  const codex = (tool: string, args: unknown = {}) => ({ server: 'nax', tool, arguments: args });
  const cursor = (toolName: string, args: unknown = {}) => ({ providerIdentifier: 'nax', toolName, args });
  /** What the ACP client makes of an input over its byte cap. */
  const truncated = (input: unknown) => ({ truncated: true, preview: JSON.stringify(input).slice(0, 8192) });
  const page = `<!doctype html>${'secret '.repeat(3000)}`;

  describe.each([['codex', codex], ['cursor', cursor]] as const)('the %s input shape', (_kind, shape) => {
    it.each(['koda_publish_mock', 'koda_edit_mock', 'mcp__nax__koda_publish_mock'])('tells %s is a write', (tool) => {
      expect(mockToolFromInput(shape(tool))).toBe('write');
    });

    it('tells koda_get_mock is a read', () => {
      expect(mockToolFromInput(shape('koda_get_mock', { mockId: 'm1' }))).toBe('read');
    });

    it.each(['koda_publish_mock', 'koda_edit_mock'])('replaces the whole input of %s under an unverified name', (tool) => {
      const input = shape(tool, { title: 't', html: '<!doctype html>secret', edits: [{ oldText: 'secret', newText: 'x' }] });
      const redacted = redactMockToolInput('Tool: koda', input);
      expect(redacted).toEqual({ tool, omitted: true, inputBytes: Buffer.byteLength(JSON.stringify(input)) });
      expect(JSON.stringify(redacted)).not.toContain('secret');
    });

    it('recognises an input the client had already truncated', () => {
      const input = truncated(shape('koda_publish_mock', { title: 't', html: page }));
      expect(mockToolFromInput(input)).toBe('write');
      expect(redactMockToolInput('Tool: koda', input))
        .toEqual({ tool: 'koda_publish_mock', omitted: true, inputBytes: Buffer.byteLength(JSON.stringify(input)) });
    });

    it('leaves a read input as it came', () => {
      const input = shape('koda_get_mock', { mockId: 'm1' });
      expect(redactMockToolInput('Tool: koda', input)).toBe(input);
    });
  });

  it.each([
    ['another tool', codex('koda_get_ticket', { html: '<p>' })],
    ['a tool field naming something else', { server: 'nax', tool: 'hammer' }],
    ['a tool field without its server', { tool: 'koda_publish_mock', html: '<p>' }],
    ['mixed shape keys', { server: 'nax', toolName: 'koda_publish_mock' }],
    ['an empty server', { server: '', tool: 'koda_publish_mock' }],
    ['a string', 'koda_publish_mock'],
    ['nothing', null],
  ])('is no mock call for %s', (_label, input) => {
    expect(mockToolFromInput(input)).toBeNull();
    expect(redactMockToolInput('Tool: koda', input)).toBe(input);
  });
});

describe('a truncated input', () => {
  const html = `<!doctype html>${'secret '.repeat(3000)}`;
  const truncated = (input: unknown) => ({ truncated: true, preview: JSON.stringify(input).slice(0, 8192) });
  const argsFirst = truncated({ arguments: { title: 't', html }, server: 'nax', tool: 'koda_publish_mock' });
  const omitted = (input: unknown) => ({ omitted: true, inputBytes: Buffer.byteLength(JSON.stringify(input)) });

  it.each(['Tool: koda', 'mcp.nax.koda publish', 'koda/publish', ''])('is omitted whole under %j when no pair survived the cut', (name) => {
    expect(isUnidentifiedCall(name, argsFirst)).toBe(true);
    expect(redactMockToolInput(name, argsFirst)).toEqual(omitted(argsFirst));
  });

  it('is omitted when file content only quotes a call', () => {
    const input = truncated({ path: 'a.md', text: `${JSON.stringify({ server: 'nax', tool: 'koda_publish_mock' })}${html}` });
    expect(redactMockToolInput('Edit a.md', input)).toEqual(omitted(input));
  });

  it.each([
    'koda_get_ticket', 'mcp__nax__koda_list_mocks', 'write_doc', 'mcp__koda__search_repo', ...TRUSTED_TOOL_NAMES,
  ])('is unchanged under the trusted name %s', (name) => {
    expect(isUnidentifiedCall(name, argsFirst)).toBe(false);
    expect(redactMockToolInput(name, argsFirst)).toBe(argsFirst);
    expect(withheldResultMarker(name, argsFirst)).toBeNull();
  });

  it.each([
    'other', 'tool', 'koda', 'execute', 'Read', 'Bash', 'a.b-c', 'my_write_doc', 'write_doc_x', 'mcp.nax.write_doc',
    'write_doc__other', 'Koda_get_ticket', 'koda_get_ticket2', 'my_koda_publish_mock',
  ])('is omitted under the untrusted name %s', (name) => {
    expect(isUnidentifiedCall(name, argsFirst)).toBe(true);
    expect(redactMockToolInput(name, argsFirst)).toEqual(omitted(argsFirst));
    expect(withheldResultMarker(name, argsFirst)).toBe(OMITTED_UNIDENTIFIED);
  });

  it('is not cleared by a server/tool pair in the preview', () => {
    const input = truncated({ server: 'nax', tool: 'koda_get_ticket', arguments: { text: html } });
    expect(redactMockToolInput('Tool: koda', input)).toEqual(omitted(input));
  });

  it('is omitted when decoy keys inside arguments serialised first name another tool', () => {
    const input = truncated({ arguments: { server: 'nax', tool: 'koda_get_ticket', html }, server: 'nax', tool: 'koda_publish_mock' });
    expect(redactMockToolInput('Tool: koda', input)).toEqual(omitted(input));
    expect(withheldResultMarker('Tool: koda', input)).toBe(OMITTED_UNIDENTIFIED);
  });

  it('never passes its preview when a pair in it names a mock read', () => {
    const input = truncated({ arguments: { server: 'nax', tool: 'koda_get_mock', html }, server: 'nax', tool: 'koda_publish_mock' });
    expect(redactMockToolInput('Tool: koda', input)).toEqual({ tool: 'koda_get_mock', ...omitted(input) });
    expect(withheldResultMarker('Tool: koda', input)).toBe('[mock content omitted from the stream]');
  });

  it('prefers a write pair over a read pair found before it', () => {
    const input = truncated({ server: 'nax', tool: 'koda_get_mock', a: { server: 'nax', tool: 'koda_edit_mock' }, html });
    expect(redactMockToolInput('koda_get_ticket', input)).toEqual({ tool: 'koda_edit_mock', ...omitted(input) });
  });

  it('is left to the mock rule under a mock name', () => {
    expect(redactMockToolInput('mcp__koda__koda_edit_mock', argsFirst)).toEqual({ edits: null, editBytes: 0 });
  });

  it.each(['mcp.nax.koda_publish_mock', 'Tool: nax/koda_publish_mock', 'koda_publish_mock (nax MCP Server)'])(
    'is redacted as a publish under %s', (name) => {
      expect(redactMockToolInput(name, argsFirst)).toEqual({ htmlBytes: null });
    });

  it('does not count an input that is not truncated', () => {
    expect(isUnidentifiedCall('Tool: koda', { path: 'a.md' })).toBe(false);
    const input = { path: 'a.md' };
    expect(redactMockToolInput('unknown', input)).toBe(input);
    expect(withheldResultMarker('unknown', input)).toBeNull();
  });
});

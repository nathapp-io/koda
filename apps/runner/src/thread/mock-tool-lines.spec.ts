import { describe, expect, it } from 'bun:test';
import { isMockReadTool, isMockWriteTool, mockToolFromInput, redactMockToolInput, redactMockToolResult } from './mock-tool-lines';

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
    ['a truncated write of a file that quotes the call', truncated({ path: 'a.md', text: JSON.stringify(codex('koda_publish_mock')) })],
    ['a string', 'koda_publish_mock'],
    ['nothing', null],
  ])('is no mock call for %s', (_label, input) => {
    expect(mockToolFromInput(input)).toBeNull();
    expect(redactMockToolInput('Tool: koda', input)).toBe(input);
  });
});

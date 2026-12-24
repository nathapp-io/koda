import { createMock } from '@golevelup/ts-vitest';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { MockException } from '../../mocks/mock.exception';
import { MOCK_LIMITS } from '../../mocks/mock-rules';
import type { MockRepository } from '../../mocks/mock.repository';
import { MocksService } from '../../mocks/mocks.service';
import { RESULT_CAP_BYTES } from '../assistant-tool.executor';
import { AssistantToolRegistry } from '../assistant-tool.registry';
import * as safety from '../assistant-tool-safety';
import { ToolActionError, ToolInputError, type AssistantTool, type ToolContext } from '../assistant-tool.types';
import { MOCK_TOOL_DESCRIPTORS } from '../koda-mock-tool-descriptors';
import { MockTools } from './mock-tools';
import { projectMockScope } from '../../mocks/mock-scope';

const HTML = '<!doctype html><html></html>';
const published = { mockId: 'm1', slug: 'inbox-row', version: 1, bytes: 28, outsideRefs: 0, replayed: false };
const CALL = { threadId: 't1', projectId: 'p1', jobId: 'j1', toolCallId: 'c1' };

function setup(over: Partial<ToolContext> = {}) {
  const service = createMock<MocksService>();
  const registry = new AssistantToolRegistry();
  new MockTools(registry, service).onModuleInit();
  const ctx = {
    projectId: 'p1', projectSlug: 'web', actor: { actorType: 'user', id: 'u1' }, threadId: 't1', jobId: 'j1', toolCallId: 'c1',
    threadKind: 'PROJECT', now: new Date(), data: (text: string) => `<data>${text}</data>`, can: async () => true, ...over,
  } as ToolContext;
  const tool = (name: string): AssistantTool => {
    const found = registry.get(name);
    if (!found) throw new Error(`${name} is not registered`);
    return found;
  };
  const run = async (name: string, input: unknown) => tool(name).execute(ctx, tool(name).parse(input));
  return { service, registry, ctx, tool, run };
}

const publishInput = { title: 'Inbox row', html: HTML };
const editInput = { mockId: 'm1', edits: [{ oldText: 'a', newText: 'b' }] };
const VALID: Record<string, unknown> = {
  koda_publish_mock: publishInput,
  koda_edit_mock: editInput,
  koda_list_mocks: {},
  koda_get_mock: { mockId: 'm1' },
};

const PROJECT = projectMockScope('p1');

describe('mock tools', () => {
  it('registers each tool with its descriptor and permission key, none of kind write', () => {
    const { tool } = setup();
    const keys = ['mock.create', 'mock.create', 'mock.read', 'mock.read'];
    MOCK_TOOL_DESCRIPTORS.slice(0, 4).forEach((descriptor, index) => {
      expect(tool(descriptor.name).descriptor).toBe(descriptor);
      expect(tool(descriptor.name).key).toBe(keys[index]);
      expect(tool(descriptor.name).kind).toBeUndefined();
    });
  });

  it('publish answers the mock line and passes actor, thread, job and toolCallId on', async () => {
    const s = setup();
    s.service.publish.mockResolvedValue(published);
    expect(await s.run('koda_publish_mock', { ...publishInput, mockId: 'm1', note: 'n' })).toBe('mock m1 v1: inbox-row (28 bytes)');
    expect(s.service.publish).toHaveBeenCalledWith({ type: 'USER', id: 'u1' }, CALL, { ...publishInput, mockId: 'm1', note: 'n' });
  });

  it('names an agent caller as an AGENT actor', async () => {
    const s = setup({ actor: { actorType: 'agent', id: 'a1' } as ToolContext['actor'] });
    s.service.publish.mockResolvedValue(published);
    await s.run('koda_publish_mock', publishInput);
    expect(s.service.publish).toHaveBeenCalledWith({ type: 'AGENT', id: 'a1' }, CALL, publishInput);
  });

  it.each([
    [3, 'note: 3 references to outside resources will not load'],
    [1, 'note: 1 reference to outside resources will not load'],
  ])('publish adds a note when outsideRefs is %i', async (outsideRefs, note) => {
    const s = setup();
    s.service.publish.mockResolvedValue({ ...published, outsideRefs });
    expect(await s.run('koda_publish_mock', publishInput)).toBe(`mock m1 v1: inbox-row (28 bytes)\n${note}`);
  });

  it('a replayed publish answers the same line', async () => {
    const s = setup();
    s.service.publish.mockResolvedValue({ ...published, replayed: true });
    expect(await s.run('koda_publish_mock', publishInput)).toBe('mock m1 v1: inbox-row (28 bytes)');
  });

  it('edit answers the mock line of the new version', async () => {
    const s = setup();
    s.service.edit.mockResolvedValue({ ...published, version: 2 });
    expect(await s.run('koda_edit_mock', editInput)).toBe('mock m1 v2: inbox-row (28 bytes)');
    expect(s.service.edit).toHaveBeenCalledWith({ type: 'USER', id: 'u1' }, CALL, editInput);
  });

  it('edit that fails names the edit 1-based', async () => {
    const s = setup();
    s.service.edit.mockRejectedValue(new MockException(400, 'mocks.editFailed', { index: 0, reason: 'not_found' }));
    await expect(s.run('koda_edit_mock', editInput)).rejects.toEqual(new ToolActionError('edit 1 not applied: not_found; nothing was stored'));
  });

  it.each([
    [new MockException(400, 'mocks.invalidHtml', { reason: 'not_html' }), new ToolInputError('html', 'not_html')],
    [new MockException(409, 'mocks.notThisThread'), new ToolInputError('mockId')],
    [new MockException(409, 'mocks.archived'), new ToolActionError('mock is archived')],
    [new MockException(409, 'mocks.tooMany'), new ToolActionError('this thread already has 200 mocks')],
    [new MockException(410, 'mocks.versionExpired'), new ToolActionError('that version was removed to save space')],
  ])('maps the service refusal %#', async (thrown, expected) => {
    const s = setup();
    s.service.publish.mockRejectedValue(thrown);
    const error: unknown = await s.run('koda_publish_mock', publishInput).catch((e: unknown) => e);
    expect(error).toEqual(expected);
    if (expected instanceof ToolInputError) expect((error as ToolInputError).refusalText).toBe(expected.refusalText);
  });

  it.each(['koda_publish_mock', 'koda_edit_mock', 'koda_get_mock'])('%s rethrows mocks.notFound as a not-found error', async (name) => {
    const s = setup();
    const missing = new MockException(404, 'mocks.notFound');
    s.service.publish.mockRejectedValue(missing);
    s.service.edit.mockRejectedValue(missing);
    s.service.readHtml.mockRejectedValue(missing);
    await expect(s.run(name, VALID[name])).rejects.toBeInstanceOf(NotFoundAppException);
  });

  it('propagates an unexpected failure unchanged', async () => {
    const s = setup();
    const broken = new Error('broken');
    s.service.publish.mockRejectedValue(broken);
    await expect(s.run('koda_publish_mock', publishInput)).rejects.toBe(broken);
  });

  it.each([
    ['threadId', { threadId: null }],
    ['jobId', { jobId: null }],
    ['toolCallId', { toolCallId: null }],
  ])('every tool refuses a caller with no %s', async (_field, over) => {
    const s = setup(over);
    for (const [name, input] of Object.entries(VALID)) {
      await expect(s.run(name, input)).rejects.toEqual(new ToolActionError('mock tools need a thread'));
    }
    expect(s.service.publish).not.toHaveBeenCalled();
    expect(s.service.edit).not.toHaveBeenCalled();
    expect(s.service.listForThread).not.toHaveBeenCalled();
    expect(s.service.readHtml).not.toHaveBeenCalled();
  });

  it('list fences all the mocks of the thread once, one line each', async () => {
    const s = setup();
    s.service.listForThread.mockResolvedValue([
      { id: 'm1', title: 'Inbox row', latestVersion: 2 },
      { id: 'm2', title: 'Header', latestVersion: 1 },
    ] as Awaited<ReturnType<MocksService['listForThread']>>);
    expect(await s.run('koda_list_mocks', {})).toMatch(
      /^<<koda-data-([0-9a-f]{16})>>\nm1 Inbox row v2\nm2 Header v1\n<<end-koda-data-\1>>$/,
    );
    expect(s.service.listForThread).toHaveBeenCalledWith(PROJECT, 't1');
  });

  it('list names the approved version of a mock that has one', async () => {
    const s = setup();
    s.service.listForThread.mockResolvedValue([
      { id: 'm1', title: 'Inbox row', latestVersion: 3, approvedVersion: 2 },
      { id: 'm2', title: 'Header', latestVersion: 1, approvedVersion: null },
    ] as Awaited<ReturnType<MocksService['listForThread']>>);
    expect(await s.run('koda_list_mocks', {})).toContain('\nm1 Inbox row v3 approved v2\nm2 Header v1\n');
  });

  it('list keeps the fence whole under the result cap and counts the mocks left out', async () => {
    const s = setup();
    const lines = Array.from({ length: 200 }, (_, i) => `mock-${String(i).padStart(21, '0')} ${'\u4e2d'.repeat(120)} v1`);
    s.service.listForThread.mockResolvedValue(
      lines.map((line) => ({ id: line.split(' ')[0], title: '\u4e2d'.repeat(120), latestVersion: 1 })) as Awaited<
        ReturnType<MocksService['listForThread']>
      >,
    );
    const result = await s.run('koda_list_mocks', {});
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(RESULT_CAP_BYTES);
    const match = /^<<koda-data-([0-9a-f]{16})>>\n([\s\S]*)\n<<end-koda-data-\1>>\n(\d+) more mocks not shown$/.exec(result);
    if (!match) throw new Error(`not a whole list: ${result.slice(-200)}`);
    const shown = (match[2] ?? '').split('\n');
    expect(shown).toEqual(lines.slice(0, shown.length));
    expect(Number(match[3])).toBe(200 - shown.length);
    // No further line would have fitted.
    const oneMore = safety.fenceData(lines.slice(0, shown.length + 1).join('\n'), match[1] ?? '');
    expect(Buffer.byteLength(`${oneMore}\n${199 - shown.length} more mocks not shown`)).toBeGreaterThan(RESULT_CAP_BYTES);
  });

  it('list masks each mock on its own, so a title cannot hide the ones after it', async () => {
    const s = setup({ data: (text: string) => safety.fenceData(safety.maskSecrets(text), 'tok') });
    s.service.listForThread.mockResolvedValue([
      { id: 'm1', title: 'TOKEN="', latestVersion: 1 },
      { id: 'm2', title: 'Header', latestVersion: 2 },
      { id: 'm3', title: 'Footer "x"', latestVersion: 3 },
    ] as Awaited<ReturnType<MocksService['listForThread']>>);

    const result = await s.run('koda_list_mocks', {});

    expect(result).toContain('\nm2 Header v2\nm3 Footer "x" v3\n');
  });

  it('list says so when the thread has no mock', async () => {
    const s = setup();
    s.service.listForThread.mockResolvedValue([]);
    expect(await s.run('koda_list_mocks', {})).toBe('no mocks in this thread');
  });

  const FENCED = /^mock m1 v(\d+): chars (\d+)-(\d+) of (\d+)(?:, \d+ masked)?\n<<koda-data-([0-9a-f]{16})>>\n([\s\S]*)\n<<end-koda-data-\5>>(?:\nmore: call koda_get_mock with version (\d+) and offset (\d+))?$/;

  /** One `koda_get_mock` result, checked whole and under the executor's cap. */
  function page(result: string) {
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(RESULT_CAP_BYTES);
    const match = FENCED.exec(result);
    if (!match) throw new Error(`not a whole page: ${result.slice(0, 200)}`);
    const [, version, start, end, total, , slice = '', moreVersion, more] = match;
    expect(Number(end) - Number(start)).toBe(slice.length);
    expect(more === undefined).toBe(end === total);
    if (more !== undefined) {
      expect(more).toBe(end);
      expect(moreVersion).toBe(version);
    }
    return { start: Number(start), end: Number(end), total: Number(total), slice, more: more === undefined ? undefined : Number(more) };
  }

  function stored(html: string) {
    const s = setup();
    s.service.readHtml.mockResolvedValue({ version: 1, html });
    const at = async (offset: number) => page(await s.run('koda_get_mock', { mockId: 'm1', offset }));
    /** Every page from `offset` on, as an agent following the `more:` lines reads them. */
    const readFrom = async (offset: number) => {
      const slices: string[] = [];
      for (let next: number | undefined = offset; next !== undefined;) {
        const read = await at(next);
        slices.push(read.slice);
        next = read.more;
      }
      return slices;
    };
    return { ...s, at, readFrom };
  }

  it('get answers a small mock in one page, of the latest version or of the version asked for', async () => {
    const s = setup();
    s.service.readHtml.mockResolvedValue({ version: 2, html: HTML });
    const result = await s.run('koda_get_mock', { mockId: 'm1' });
    expect(page(result)).toEqual({ start: 0, end: HTML.length, total: HTML.length, slice: HTML, more: undefined });
    expect(result).toContain('mock m1 v2:');
    expect(s.service.readHtml).toHaveBeenLastCalledWith(PROJECT, 'm1', undefined);
    await s.run('koda_get_mock', { mockId: 'm1', version: 1 });
    expect(s.service.readHtml).toHaveBeenLastCalledWith(PROJECT, 'm1', 1);
  });

  const TOKEN = `ghp_${'Q7rT9wZ2kL'.repeat(4).slice(0, 36)}`;

  it.each([
    ['two secrets', `<p>${TOKEN}</p><p>PASSWORD=hunter2hunter2</p>`, ', 2 masked'],
    ['a secret beside a placeholder already stored', `<p>[masked]</p><p>${TOKEN}</p>`, ', 1 masked'],
    ['only a placeholder already stored', '<p>[masked]</p>', ''],
    ['nothing masked', HTML, ''],
  ])('get counts what it masked in the header: %s', async (_label, html, suffix) => {
    const s = setup();
    s.service.readHtml.mockResolvedValue({ version: 2, html });
    const result = await s.run('koda_get_mock', { mockId: 'm1' });
    const total = safety.maskSecrets(html).length;
    const header = `mock m1 v2: chars 0-${total} of ${total}${suffix}`;

    expect(result.split('\n')[0]).toBe(header);
    expect(s.tool('koda_get_mock').stored?.(result)).toBe(
      `${header}\n[page not stored; call koda_get_mock again to read it]`,
    );
  });

  it('keeps only the header of a page for the audit row', async () => {
    const s = setup();
    s.service.readHtml.mockResolvedValue({ version: 2, html: HTML });
    const result = await s.run('koda_get_mock', { mockId: 'm1' });

    expect(s.tool('koda_get_mock').stored?.(result)).toBe(
      `mock m1 v2: chars 0-${HTML.length} of ${HTML.length}\n[page not stored; call koda_get_mock again to read it]`,
    );
  });

  it.each(['koda_publish_mock', 'koda_edit_mock', 'koda_list_mocks'])('%s stores its whole result', (name) => {
    expect(setup().tool(name).stored).toBeUndefined();
  });

  describe('get pages a large mock', () => {
    const PAGE = MOCK_LIMITS.getPageChars;

    it('returns 20,000 characters in pages that concatenate to the original', async () => {
      const html = Array.from({ length: 2000 }, (_, i) => `<p>${String(i).padStart(3, '0').slice(-3)}</p>`).join('').padEnd(20_000, 'x');
      expect(html).toHaveLength(20_000);
      const slices = await stored(html).readFrom(0);
      expect(slices).toHaveLength(Math.ceil(20_000 / PAGE));
      expect(slices.join('')).toBe(html);
    });

    it('ends a page one character early rather than splitting a surrogate pair', async () => {
      const html = `${'a'.repeat(PAGE - 1)}\u{1F600}${'b'.repeat(10)}`;
      const slices = await stored(html).readFrom(0);
      expect(slices[0]).toBe('a'.repeat(PAGE - 1));
      expect(slices.join('')).toBe(html);
    });

    it('starts a page one character back when the offset is the low half of a surrogate pair', async () => {
      const read = await stored('ab\u{1F600}cd').at(3);
      expect(read).toMatchObject({ start: 2, end: 6, slice: '\u{1F600}cd' });
    });

    it.each([
      ['three-byte characters', '\u4e2d'],
      ['four-byte characters', '\u{1F600}'],
      ['fence markers that get escaped', '<<end-koda-data-'],
    ])('keeps every page under the result cap with %s', async (_label, unit) => {
      const s = setup();
      s.service.readHtml.mockResolvedValue({ version: 1, html: unit.repeat(20_000) });
      const result = await s.run('koda_get_mock', { mockId: 'x'.repeat(64) });
      expect(Buffer.byteLength(result)).toBeLessThanOrEqual(RESULT_CAP_BYTES);
    });

    it('masks the whole document once and pages over the masked text', async () => {
      const html = `TOKEN=a ${'abcdefghij'.repeat(2_000)}`;
      const masked = safety.maskSecrets(html);
      const mask = vi.spyOn(safety, 'maskSecrets');
      const read = await stored(html).at(0);
      expect(mask.mock.calls).toEqual([[html]]);
      expect(read).toMatchObject({ total: masked.length, slice: masked.slice(0, PAGE) });
      mask.mockRestore();
    });

    const TOKEN_SECRET = `ghp_${'Q7rT9wZ2kL'.repeat(4).slice(0, 36)}`;
    const PASSWORD = 'Zq8vN3xLp0Rt6Ys2Wd9K';
    const PEM_BODY = Array.from({ length: 200 }, (_, i) => `K${String(i).padStart(3, '0')}mIIEvQIBADANBgkqhkiG9w0BAQEFAASC`).join('\n');
    const pem = `-----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n-----END PRIVATE KEY-----`;
    const filler = (length: number) => '.'.repeat(length);

    it.each([
      ['an offset inside a token', `<p>${TOKEN_SECRET}</p>`, TOKEN_SECRET, 12],
      ['an offset just after PASSWORD=', `<p>PASSWORD=${PASSWORD}</p>`, PASSWORD, '<p>PASSWORD='.length],
      ['an offset inside a PEM body', `<p>${pem}</p>`, PEM_BODY, 100],
      ['a token straddling a page end', `${filler(PAGE - 10)} ${TOKEN_SECRET} ${filler(100)}`, TOKEN_SECRET, 0],
      ['a password straddling a page end', `${filler(PAGE - 15)} PASSWORD=${PASSWORD} ${filler(100)}`, PASSWORD, 0],
      ['a PEM block longer than one page', `${filler(100)}${pem}${filler(PAGE)}`, PEM_BODY, 0],
    ])('never shows a secret: %s', async (_label, html, secret, offset) => {
      expect(secret.length).toBeGreaterThanOrEqual(20);
      const s = stored(html);
      const slices = await s.readFrom(Math.min(offset, safety.maskSecrets(html).length));
      const joined = slices.join('');
      // Not even a fragment of it: every run of 8 of its characters is absent.
      for (let i = 0; i + 8 <= secret.length; i += 1) {
        const fragment = secret.slice(i, i + 8);
        expect(joined.includes(fragment), fragment).toBe(false);
        for (const slice of slices) expect(slice.includes(fragment), fragment).toBe(false);
      }
    });

    it('takes an offset up to the end of the masked text and refuses one beyond it', async () => {
      const html = `PASSWORD=${PASSWORD}`;
      const total = safety.maskSecrets(html).length;
      expect(total).toBeLessThan(html.length);
      const s = stored(html);
      expect(await s.at(total)).toMatchObject({ start: total, end: total, slice: '' });
      await expect(s.run('koda_get_mock', { mockId: 'm1', offset: total + 1 })).rejects.toEqual(new ToolInputError('offset'));
    });
  });

  describe('sizes are UTF-8 bytes', () => {
    /** Three-byte characters padded with ASCII to exactly `bytes`. */
    const sized = (bytes: number) => '\u4e2d'.repeat(Math.floor(bytes / 3)) + 'a'.repeat(bytes % 3);

    it('publish accepts html of the size limit and refuses one byte more', () => {
      const { tool } = setup();
      const parse = (html: string) => tool('koda_publish_mock').parse({ title: 't', html });
      expect(() => parse(sized(MOCK_LIMITS.maxBytes))).not.toThrow();
      expect(() => parse(sized(MOCK_LIMITS.maxBytes + 1))).toThrow(new ToolInputError('html', 'too large'));
    });

    it('edit accepts texts totalling the size limit and refuses one byte more', () => {
      const { tool } = setup();
      const parse = (total: number) => tool('koda_edit_mock').parse({
        mockId: 'm1', edits: [{ oldText: sized(300_000), newText: sized(total - 300_000) }],
      });
      expect(() => parse(MOCK_LIMITS.maxBytes)).not.toThrow();
      expect(() => parse(MOCK_LIMITS.maxBytes + 1)).toThrow(new ToolInputError('edits', 'total size'));
    });
  });

  const edit = { oldText: 'a', newText: 'b' };
  it.each([
    ['koda_publish_mock', 'title', { ...publishInput, title: '' }],
    ['koda_publish_mock', 'title', { ...publishInput, title: 'x'.repeat(MOCK_LIMITS.titleMax + 1) }],
    ['koda_publish_mock', 'title', { html: HTML }],
    ['koda_publish_mock', 'html', { title: 't' }],
    ['koda_publish_mock', 'html', { title: 't', html: '' }],
    ['koda_publish_mock', 'mockId', { ...publishInput, mockId: '' }],
    ['koda_publish_mock', 'mockId', { ...publishInput, mockId: 'x'.repeat(65) }],
    ['koda_publish_mock', 'note', { ...publishInput, note: 'x'.repeat(MOCK_LIMITS.noteMax + 1) }],
    ['koda_publish_mock', 'note', { ...publishInput, note: 1 }],
    ['koda_edit_mock', 'mockId', { edits: [edit] }],
    ['koda_edit_mock', 'edits', { mockId: 'm1' }],
    ['koda_edit_mock', 'edits', { mockId: 'm1', edits: [] }],
    ['koda_edit_mock', 'edits', { mockId: 'm1', edits: Array.from({ length: MOCK_LIMITS.maxEdits + 1 }, () => edit) }],
    ['koda_edit_mock', 'oldText', { mockId: 'm1', edits: [{ oldText: '', newText: 'b' }] }],
    ['koda_edit_mock', 'oldText', { mockId: 'm1', edits: [null] }],
    ['koda_edit_mock', 'oldText', { mockId: 'm1', edits: [{ oldText: 'x'.repeat(MOCK_LIMITS.editTextMax + 1), newText: 'b' }] }],
    ['koda_edit_mock', 'newText', { mockId: 'm1', edits: [{ oldText: 'a' }] }],
    ['koda_edit_mock', 'newText', { mockId: 'm1', edits: [{ oldText: 'a', newText: 'x'.repeat(MOCK_LIMITS.editTextMax + 1) }] }],
    ['koda_edit_mock', 'note', { ...editInput, note: 'x'.repeat(MOCK_LIMITS.noteMax + 1) }],
    ['koda_get_mock', 'mockId', {}],
    ['koda_get_mock', 'version', { mockId: 'm1', version: 0 }],
    ['koda_get_mock', 'version', { mockId: 'm1', version: 1.5 }],
    ['koda_get_mock', 'version', { mockId: 'm1', version: '1' }],
    ['koda_get_mock', 'offset', { mockId: 'm1', offset: -1 }],
    ['koda_get_mock', 'offset', { mockId: 'm1', offset: 1.5 }],
    ['koda_get_mock', 'offset', { mockId: 'm1', offset: '0' }],
  ])('%s refuses a bad %s (%#)', (name, field, input) => {
    const { tool } = setup();
    expect(() => tool(name).parse(input)).toThrow(new ToolInputError(field));
  });

  it.each([
    ['koda_publish_mock', 'html', { title: 't', html: '<!doctype html><p>key: [masked]</p>' }],
    ['koda_edit_mock', 'edits', { mockId: 'm1', edits: [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: 'x [masked] y' }] }],
  ])('%s refuses the masked placeholder in its %s', (name, field, input) => {
    const { tool } = setup();
    expect(() => tool(name).parse(input)).toThrow(new ToolInputError(field, 'contains [masked]'));
  });

  it('edit may replace text that holds the placeholder', () => {
    const { tool } = setup();
    expect(() => tool('koda_edit_mock').parse({ mockId: 'm1', edits: [{ oldText: '[masked]', newText: 'b' }] })).not.toThrow();
  });

  it.each(['koda_publish_mock', 'koda_edit_mock'])('%s tells the agent never to publish the placeholder', (name) => {
    expect(setup().tool(name).descriptor.description).toContain(
      'koda_get_mock replaces secret-looking values with [masked]; never publish that placeholder. To change part of ' +
      'a mock, use koda_edit_mock on text that does not include it.',
    );
  });

  it('accepts inputs at the limits', () => {
    const { tool } = setup();
    expect(() => tool('koda_publish_mock').parse({
      title: 'x'.repeat(MOCK_LIMITS.titleMax), html: 'x'.repeat(MOCK_LIMITS.maxBytes), note: 'x'.repeat(MOCK_LIMITS.noteMax),
    })).not.toThrow();
    expect(() => tool('koda_edit_mock').parse({
      mockId: 'x'.repeat(64),
      edits: Array.from({ length: MOCK_LIMITS.maxEdits }, () => ({ oldText: 'x', newText: '' })),
    })).not.toThrow();
    expect(() => tool('koda_edit_mock').parse({
      mockId: 'm1',
      edits: [{ oldText: 'x'.repeat(MOCK_LIMITS.editTextMax), newText: 'x'.repeat(MOCK_LIMITS.editTextMax) }],
    })).not.toThrow();
  });
});

/**
 * mock-workspace-threads: the write tools name a mock by id. Another thread's workspace mock must be answered as a mock
 * that does not exist, and its row never locked; these run the tools over the real service.
 */
describe('mock write tools and another thread\'s mock', () => {
  const doors: Record<string, { kind: string; createdById: string }> = {
    'thread-workspace': { kind: 'WORKSPACE', createdById: 'u1' },
    'thread-other-workspace': { kind: 'WORKSPACE', createdById: 'u1' },
    'thread-project': { kind: 'PROJECT', createdById: 'u1' },
    'thread-other-project': { kind: 'PROJECT', createdById: 'u1' },
  };
  const row = (id: string, threadId: string) => ({ id, projectId: 'p1', threadId, status: 'ACTIVE', latestVersion: 1 });
  const mocks = new Map([
    ['mock-workspace', row('mock-workspace', 'thread-workspace')],
    ['mock-project', row('mock-project', 'thread-project')],
  ]);

  const callFrom = async (threadId: string, name: string, mockId: string) => {
    const rows = createMock<MockRepository>();
    rows.findById.mockImplementation(async (id) => (mocks.get(id) ?? null) as never);
    rows.lockById.mockImplementation(async (id) => (mocks.get(id) ?? null) as never);
    rows.findThreadDoor.mockImplementation(async (id) => doors[id] ?? null);
    rows.findReplay.mockResolvedValue(null);
    const audit = { audited: (fn: () => Promise<unknown>) => fn() };
    const service = new MocksService(rows, null as never, audit as never, null as never, null as never, null as never);
    const registry = new AssistantToolRegistry();
    new MockTools(registry, service).onModuleInit();
    const tool = registry.get(name) as AssistantTool;
    const ctx = { projectId: 'p1', actor: { actorType: 'user', id: 'u1' }, threadId, jobId: 'j1', toolCallId: 'c1' } as ToolContext;
    const input = name === 'koda_publish_mock' ? { ...publishInput, mockId } : { ...editInput, mockId };
    const error: unknown = await tool.execute(ctx, tool.parse(input)).then(() => null, (e: unknown) => e);
    return { error, rows };
  };

  describe.each(['koda_publish_mock', 'koda_edit_mock'])('%s', (name) => {
    it.each([
      ['a project thread', 'thread-project'],
      ['another workspace thread of the same person', 'thread-other-workspace'],
    ])('answers a workspace mock to %s as a missing mock, without locking it', async (_from, threadId) => {
      const control = await callFrom(threadId, name, 'mock-none');
      const refused = await callFrom(threadId, name, 'mock-workspace');

      expect(control.error).toBeInstanceOf(NotFoundAppException);
      expect(refused.error).toEqual(control.error);
      expect(refused.rows.lockById).not.toHaveBeenCalled();
    });

    it('still tells another project thread that a project mock is of another thread, without locking it', async () => {
      const refused = await callFrom('thread-other-project', name, 'mock-project');

      expect(refused.error).toEqual(new ToolInputError('mockId'));
      expect(refused.rows.lockById).not.toHaveBeenCalled();
    });

    it('answers a project mock to a workspace thread as a missing mock, without locking it', async () => {
      const control = await callFrom('thread-workspace', name, 'mock-none');
      const refused = await callFrom('thread-workspace', name, 'mock-project');

      expect(refused.error).toEqual(control.error);
      expect(refused.error).toBeInstanceOf(NotFoundAppException);
      expect(refused.rows.lockById).not.toHaveBeenCalled();
    });
  });
});

describe('mock tools in a WORKSPACE thread', () => {
  const MINE = { kind: 'workspace', userId: 'u1' } as const;
  const workspace = () => {
    const s = setup({ threadKind: 'WORKSPACE' });
    s.service.get.mockResolvedValue({ threadId: 't1' } as never);
    s.service.listForThread.mockResolvedValue([]);
    s.service.readHtml.mockResolvedValue({ version: 1, html: HTML });
    return s;
  };

  it.each([
    ['koda_publish_mock', 'create'], ['koda_edit_mock', 'create'], ['koda_list_mocks', 'read'], ['koda_get_mock', 'read'],
  ])('%s is a thread tool whose key follows the thread kind', (name, action) => {
    const tool = setup().tool(name);
    expect(tool.scope).toBe('thread');
    expect(tool.keyFor?.('WORKSPACE')).toBe(`mock.workspace.${action}`);
    expect(tool.keyFor?.('REPO')).toBe(`mock.${action}`);
    expect(tool.keyFor?.('PROJECT')).toBe(`mock.${action}`);
  });

  it('lists the calling thread through the workspace door', async () => {
    const s = workspace();
    await s.run('koda_list_mocks', {});
    expect(s.service.listForThread).toHaveBeenCalledWith(MINE, 't1');
  });

  it('reads a mock of the calling thread through the workspace door', async () => {
    const s = workspace();
    await s.run('koda_get_mock', { mockId: 'm1' });
    expect(s.service.get).toHaveBeenCalledWith(MINE, 'm1');
    expect(s.service.readHtml).toHaveBeenCalledWith(MINE, 'm1', undefined);
  });

  it('answers a mock of another thread of the same person as a missing one, without reading it', async () => {
    const s = workspace();
    s.service.get.mockResolvedValue({ threadId: 't2' } as never);
    await expect(s.run('koda_get_mock', { mockId: 'm1' })).rejects.toBeInstanceOf(NotFoundAppException);
    expect(s.service.readHtml).not.toHaveBeenCalled();
  });
});

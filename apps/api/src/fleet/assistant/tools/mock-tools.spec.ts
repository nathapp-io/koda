import { createMock } from '@golevelup/ts-vitest';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { MockException } from '../../mocks/mock.exception';
import { MOCK_LIMITS } from '../../mocks/mock-rules';
import { MocksService } from '../../mocks/mocks.service';
import { AssistantToolRegistry } from '../assistant-tool.registry';
import { ToolActionError, ToolInputError, type AssistantTool, type ToolContext } from '../assistant-tool.types';
import { MOCK_TOOL_DESCRIPTORS } from '../koda-tool-descriptors';
import { MockTools } from './mock-tools';

const HTML = '<!doctype html><html></html>';
const published = { mockId: 'm1', slug: 'inbox-row', version: 1, bytes: 28, outsideRefs: 0, replayed: false };
const CALL = { threadId: 't1', projectId: 'p1', jobId: 'j1', toolCallId: 'c1' };

function setup(over: Partial<ToolContext> = {}) {
  const service = createMock<MocksService>();
  const registry = new AssistantToolRegistry();
  new MockTools(registry, service).onModuleInit();
  const ctx = {
    projectId: 'p1', projectSlug: 'web', actor: { actorType: 'user', id: 'u1' }, threadId: 't1', jobId: 'j1', toolCallId: 'c1',
    now: new Date(), data: (text: string) => `<data>${text}</data>`, can: async () => true, ...over,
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

describe('mock tools', () => {
  it('registers each tool with its descriptor and permission key, none of kind write', () => {
    const { tool } = setup();
    const keys = ['mock.create', 'mock.create', 'mock.read', 'mock.read'];
    MOCK_TOOL_DESCRIPTORS.forEach((descriptor, index) => {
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

  it('list answers one fenced line per mock of the thread', async () => {
    const s = setup();
    s.service.listForThread.mockResolvedValue([
      { id: 'm1', title: 'Inbox row', latestVersion: 2 },
      { id: 'm2', title: 'Header', latestVersion: 1 },
    ] as Awaited<ReturnType<MocksService['listForThread']>>);
    expect(await s.run('koda_list_mocks', {})).toBe('<data>m1 Inbox row v2</data>\n<data>m2 Header v1</data>');
    expect(s.service.listForThread).toHaveBeenCalledWith('p1', 't1');
  });

  it('list says so when the thread has no mock', async () => {
    const s = setup();
    s.service.listForThread.mockResolvedValue([]);
    expect(await s.run('koda_list_mocks', {})).toBe('no mocks in this thread');
  });

  it('get answers the fenced HTML of the latest version, or of the version asked for', async () => {
    const s = setup();
    s.service.readHtml.mockResolvedValue({ version: 2, html: HTML });
    expect(await s.run('koda_get_mock', { mockId: 'm1' })).toBe(`<data>${HTML}</data>`);
    expect(s.service.readHtml).toHaveBeenLastCalledWith('p1', 'm1', undefined);
    await s.run('koda_get_mock', { mockId: 'm1', version: 1 });
    expect(s.service.readHtml).toHaveBeenLastCalledWith('p1', 'm1', 1);
  });

  const edit = { oldText: 'a', newText: 'b' };
  it.each([
    ['koda_publish_mock', 'title', { ...publishInput, title: '' }],
    ['koda_publish_mock', 'title', { ...publishInput, title: 'x'.repeat(MOCK_LIMITS.titleMax + 1) }],
    ['koda_publish_mock', 'title', { html: HTML }],
    ['koda_publish_mock', 'html', { title: 't' }],
    ['koda_publish_mock', 'html', { title: 't', html: '' }],
    ['koda_publish_mock', 'html', { title: 't', html: 'x'.repeat(MOCK_LIMITS.maxBytes + 1) }],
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
  ])('%s refuses a bad %s (%#)', (name, field, input) => {
    const { tool } = setup();
    expect(() => tool(name).parse(input)).toThrow(new ToolInputError(field));
  });

  it('accepts inputs at the limits', () => {
    const { tool } = setup();
    expect(() => tool('koda_publish_mock').parse({
      title: 'x'.repeat(MOCK_LIMITS.titleMax), html: 'x'.repeat(MOCK_LIMITS.maxBytes), note: 'x'.repeat(MOCK_LIMITS.noteMax),
    })).not.toThrow();
    expect(() => tool('koda_edit_mock').parse({
      mockId: 'x'.repeat(64),
      edits: Array.from({ length: MOCK_LIMITS.maxEdits }, () => ({ oldText: 'x'.repeat(MOCK_LIMITS.editTextMax), newText: '' })),
    })).not.toThrow();
  });
});

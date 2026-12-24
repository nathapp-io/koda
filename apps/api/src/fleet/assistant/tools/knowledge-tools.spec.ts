import { Test, type TestingModule } from '@nestjs/testing';
import type { IPageResult } from '@nathapp/nestjs-data';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { KODA_TOOL_LIMITS } from '@nathapp/fleet-protocol';
import { KnowledgeIndexService } from '../../knowledge/knowledge-index.service';
import { KnowledgeSearchService } from '../../knowledge/knowledge-search.service';
import { MemoryGovernanceService } from '../../../memory/memory-governance.service';
import type { MemoryItem } from '../../../memory/memory-item-repository';
import { PrismaMemoryItemRepository } from '../../../memory/prisma-memory-item.repository';
import { encodeTimelineCursor } from '../../../memory/timeline-cursor';
import type { TimelineEvent, TimelineResponse } from '../../../memory/timeline.service';
import { TimelineService } from '../../../memory/timeline.service';
import { TicketsService } from '../../../tickets/tickets.service';
import { AssistantToolRegistry } from '../assistant-tool.registry';
import { ToolInputError, type ToolContext } from '../assistant-tool.types';
import { KODA_TOOL_DESCRIPTORS, KNOWLEDGE_TOOL_DESCRIPTORS } from '../koda-tool-descriptors';
import { KnowledgeTools, getMemoryTool, memorySearchTool, timelineTool } from './knowledge-tools';

const TOOL_NAMES = ['koda_memory_search', 'koda_get_memory', 'koda_timeline'] as const;

/** The parser never touches the service, so the stub only satisfies the DI graph. */
const stubMemory = {} as MemoryGovernanceService;
const stubTimeline = {} as TimelineService;
const stubTickets = {} as TicketsService;
const stubSearch = {} as KnowledgeSearchService;
const stubIndex = {} as KnowledgeIndexService;

/** The `reason` a parser refuses with; fails loudly when it accepts or throws something else. */
function reasonOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ToolInputError);
    return (error as ToolInputError).reason;
  }
  throw new Error('expected the parser to refuse this input');
}

const FENCE_OPEN = '<<koda-data-0000000000000000>>';
const FENCE_CLOSE = '<<end-koda-data-0000000000000000>>';

const ctx = {
  projectId: 'project-1',
  projectSlug: 'web',
  // A full principal, because memory-notes US-005 builds the read's owner from it (`ownerTypeFor`).
  actor: { id: 'dev-1', actorType: 'agent' },
  threadId: 'thread-1',
  jobId: 'job-1',
  now: new Date('2026-10-15T00:00:00.000Z'),
  data: (text: string) => `${FENCE_OPEN}\n${text}\n${FENCE_CLOSE}`,
} as unknown as ToolContext;

/** memory-notes US-005: the owner every memory read in this file asks for, built from `ctx.actor`. */
const CTX_OWNER = { ownerType: 'AGENT', ownerId: 'dev-1' };

const item = (over: Partial<MemoryItem> = {}): MemoryItem => ({
  id: 'mem-1',
  projectId: 'project-1',
  scope: 'project',
  kind: 'FACT',
  subject: 'Deploy pipeline',
  predicate: 'status',
  object: 'green',
  status: 'active',
  confidence: 0.9,
  createdAt: new Date('2026-10-01T00:00:00.000Z'),
  updatedAt: new Date('2026-10-15T00:00:00.000Z'),
  ...over,
});

const page = (records: MemoryItem[], over: Partial<IPageResult<MemoryItem>> = {}): IPageResult<MemoryItem> => ({
  records, total: records.length, current: 1, size: 20, hasNext: false, hasPrev: false, ...over,
});

/** The tool under test, with the service's own page answer stubbed. */
const toolWith = (answer: IPageResult<MemoryItem>) => {
  const getProjectMemory = vi.fn(async (..._args: Parameters<MemoryGovernanceService['getProjectMemory']>) => answer);
  return { getProjectMemory, tool: memorySearchTool({ getProjectMemory } as unknown as MemoryGovernanceService) };
};

// The real registry, filled by KnowledgeTools.onModuleInit through Nest's lifecycle.
describe('knowledge tools (US-004)', () => {
  let module: TestingModule;
  let registry: AssistantToolRegistry;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      providers: [
        KnowledgeTools,
        AssistantToolRegistry,
        { provide: MemoryGovernanceService, useValue: stubMemory },
        { provide: TimelineService, useValue: stubTimeline },
        { provide: TicketsService, useValue: stubTickets },
        { provide: KnowledgeSearchService, useValue: stubSearch },
        { provide: KnowledgeIndexService, useValue: stubIndex },
      ],
    }).compile();
    await module.init();
    registry = module.get(AssistantToolRegistry);
  });

  afterAll(async () => {
    await module.close();
  });

  it('AC-1: registers each knowledge tool with its KODA_TOOL_DESCRIPTORS entry as its descriptor', () => {
    for (const name of TOOL_NAMES) {
      const tool = registry.get(name);
      expect(tool).toBeDefined();
      expect(tool?.descriptor).toBe(KODA_TOOL_DESCRIPTORS.find((descriptor) => descriptor.name === name));
    }
    expect(KODA_TOOL_DESCRIPTORS.map((descriptor) => descriptor.name)).toEqual(expect.arrayContaining([...TOOL_NAMES]));
  });

  it('declares a read key for every knowledge tool', () => {
    for (const name of ['koda_memory_search', 'koda_get_memory', 'koda_timeline']) {
      expect({ name, key: registry.get(name)?.key }).toEqual({ name, key: name === 'koda_timeline' ? 'timeline.read' : 'memory.read' });
    }
  });

  it('AC-15: after onModuleInit the registry holds koda_get_memory, a read tool on memory.read', () => {
    const tool = registry.get('koda_get_memory');

    expect(tool).toBeDefined();
    expect(tool?.descriptor.name).toBe('koda_get_memory');
    expect(tool?.key).toBe('memory.read');
    expect(tool?.kind).toBeUndefined();
  });

  it('AC-1: the knowledge catalog names all five tools in order, and the catalog stays inside the tool limit', () => {
    expect(KNOWLEDGE_TOOL_DESCRIPTORS.map((descriptor) => descriptor.name))
      .toEqual(['koda_memory_search', 'koda_get_memory', 'koda_timeline', 'koda_kb_search', 'koda_get_doc']);
    expect(KODA_TOOL_DESCRIPTORS.length).toBeLessThanOrEqual(KODA_TOOL_LIMITS.maxTools);
    expect(new Set(KODA_TOOL_DESCRIPTORS.map((descriptor) => descriptor.name)).size).toBe(KODA_TOOL_DESCRIPTORS.length);
  });

  it('AC-1: registers the two documentation tools with the catalog entries and member permission', () => {
    for (const name of ['koda_kb_search', 'koda_get_doc']) {
      const tool = registry.get(name);
      expect(tool?.descriptor).toBe(KODA_TOOL_DESCRIPTORS.find((descriptor) => descriptor.name === name));
      expect(tool?.key).toBe(name === 'koda_kb_search' ? 'kb.search' : 'kb.read');
    }
  });

  it('AC-11: the parser refuses each invalid field with its own reason', () => {
    const tool = memorySearchTool(stubMemory);
    const cases: Array<[string, unknown, string]> = [
      ['an empty text', { text: '' }, 'text'],
      ['a whitespace-only text', { text: '   ' }, 'text'],
      ['a 101-character text', { text: 'x'.repeat(101) }, 'text'],
      // MemoryKind.NOTE is a real kind since US-001 (memory notes); MEMO is not a kind at all.
      ['an unknown kind', { kind: 'MEMO' }, 'kind'],
      ['an unknown status', { status: 'deleted' }, 'status'],
      ['page 0', { page: 0 }, 'page'],
      ['a fractional page', { page: 1.5 }, 'page'],
    ];
    for (const [label, input, reason] of cases) expect(reasonOf(() => tool.parse(input)), label).toBe(reason);
  });

  it('parse keeps the filters it was given and defaults page to 1', () => {
    const tool = memorySearchTool(stubMemory);
    expect(tool.parse({ text: 'deploy', kind: 'DECISION', status: 'superseded', page: 2 })).toEqual({
      text: 'deploy', kind: 'DECISION', status: 'superseded', page: 2,
    });
    expect(tool.parse({})).toEqual({ text: undefined, kind: undefined, status: undefined, page: 1 });
    expect(tool.parse(null)).toEqual({ text: undefined, kind: undefined, status: undefined, page: 1 });
    // The API's own spellings of kind, status, a 1-character and a 100-character text are all accepted.
    expect(tool.parse({ text: 'x' })).toMatchObject({ text: 'x' });
    expect(tool.parse({ text: 'x'.repeat(100) })).toMatchObject({ text: 'x'.repeat(100) });
    for (const kind of ['FACT', 'DECISION', 'PREFERENCE', 'CONSTRAINT', 'INCIDENT_PATTERN']) {
      expect(tool.parse({ kind })).toMatchObject({ kind });
    }
    for (const status of ['active', 'superseded', 'rejected']) {
      expect(tool.parse({ status })).toMatchObject({ status });
    }
  });
});

describe('koda_memory_search execute (US-004)', () => {
  // memory-notes US-003: with a text the tool sends no orderBy, so the API answers in rank order; without
  // one it keeps asking for newest-updatedAt first.
  it('AC-16: asks for the thread project one page of 20 with no orderBy when a text is given', async () => {
    const { getProjectMemory, tool } = toolWith(page([item()]));

    await tool.execute(ctx, tool.parse({ text: 'deploy', kind: 'FACT', status: 'active', page: 3 }));

    const query = getProjectMemory.mock.calls[0][0];
    expect(query).toEqual({
      projectId: 'project-1', text: 'deploy', kind: 'FACT', status: 'active', owner: CTX_OWNER,
    });
    expect('orderBy' in query).toBe(false);
    expect(getProjectMemory.mock.calls[0][1]).toEqual({ current: 3, size: 20 });
  });

  it('AC-16: asks for newest-updatedAt first when no text is given', async () => {
    const { getProjectMemory, tool } = toolWith(page([item()]));

    await tool.execute(ctx, tool.parse({ kind: 'FACT', page: 2 }));

    expect(getProjectMemory).toHaveBeenCalledWith(
      { projectId: 'project-1', text: undefined, kind: 'FACT', status: undefined, orderBy: 'updatedAt', owner: CTX_OWNER },
      { current: 2, size: 20 },
    );
  });

  // memory-notes US-005: the tool reads the caller's own user notes beside the project's, and says which is which.
  it('AC-9: passes the owner the context actor makes, never one the input names', async () => {
    const { getProjectMemory, tool } = toolWith(page([]));

    await tool.execute(ctx, tool.parse({ text: 'deploy', owner: { ownerType: 'AGENT', ownerId: 'someone-else' } }));

    expect(getProjectMemory.mock.calls[0][0]).toMatchObject({ owner: CTX_OWNER });
    expect(JSON.stringify(getProjectMemory.mock.calls[0][0])).not.toContain('someone-else');
  });

  it('AC-9: every header line ends with the scope of its own item', async () => {
    const { tool } = toolWith(page([
      item({ id: 'mem-project', projectId: 'project-1', scope: 'project' }),
      item({ id: 'mem-user', projectId: null, scope: 'user', kind: 'NOTE', subject: 'working-style', predicate: 'user', object: 'body', description: 'index line' }),
    ]));

    const content = await tool.execute(ctx, tool.parse({}));

    const headers = content.split('\n').filter((line) => line.startsWith('memory:'));
    expect(headers).toHaveLength(2);
    expect(headers[0].endsWith('scope project')).toBe(true);
    expect(headers[1].endsWith('scope user')).toBe(true);
  });

  it('AC-7: each item is a header line and one fence holding subject, predicate and object', async () => {
    // 0.9 rather than a third decimal: `toFixed(2)` is the contract, and a value like 0.855 is not exact in binary.
    const { tool } = toolWith(page([item({ confidence: 0.9 })]));

    const content = await tool.execute(ctx, tool.parse({}));

    expect(content).toBe(
      [
        'memory:mem-1 FACT active confidence 0.90 updated 2026-10-15T00:00:00.000Z scope project',
        FENCE_OPEN,
        'Deploy pipeline status green',
        FENCE_CLOSE,
      ].join('\n'),
    );
  });

  it('omits a null object from the fenced line', async () => {
    const { tool } = toolWith(page([item({ subject: 'ticket:2', predicate: 'in_progress_since', object: undefined })]));

    const content = await tool.execute(ctx, tool.parse({}));

    expect(content.split('\n').at(2)).toBe('ticket:2 in_progress_since');
  });

  it('AC-8: a full page ends with the next-page line', async () => {
    const records = Array.from({ length: 20 }, (_, index) => item({ id: `mem-${index}`, confidence: 0.5 }));
    const { tool } = toolWith(page(records, { total: 21, hasNext: true }));

    const lines = (await tool.execute(ctx, tool.parse({ page: 1 }))).split('\n');

    expect(lines.filter((line) => line.startsWith('memory:'))).toHaveLength(20);
    expect(lines.at(-1)).toBe('more: call koda_memory_search with page 2');
  });

  it('AC-9: no matching item answers the single line no memory items', async () => {
    const { tool } = toolWith(page([]));

    expect(await tool.execute(ctx, tool.parse({ page: 5 }))).toBe('no memory items');
  });
});

// ---------------------------------------------------------------------------
// memory-notes US-002 — a note is listed by its index line and read by id
// ---------------------------------------------------------------------------

/** A stored note: the slug is `subject`, the type `predicate`, the Markdown body `object`. */
const noteItem = (over: Partial<MemoryItem> = {}): MemoryItem =>
  item({
    id: 'note-1', kind: 'NOTE', subject: 'replay-budget', predicate: 'project',
    object: 'SECRET-BODY', description: 'replay budget', ...over,
  });

describe('koda_memory_search notes (memory-notes US-002)', () => {
  it('AC-10: a note is listed as slug, type and index line, and its body is never answered', async () => {
    const { tool } = toolWith(page([noteItem()]));

    const content = await tool.execute(ctx, tool.parse({}));

    expect(content).toContain(`${FENCE_OPEN}\nreplay-budget project replay budget\n${FENCE_CLOSE}`);
    expect(content).not.toContain('SECRET-BODY');
    expect(content.split('\n')).toEqual([
      'memory:note-1 NOTE active confidence 0.90 updated 2026-10-15T00:00:00.000Z scope project',
      FENCE_OPEN,
      'replay-budget project replay budget',
      FENCE_CLOSE,
    ]);
  });

  it('AC-11: a fact of the same page still renders its fenced subject, predicate and object', async () => {
    const { tool } = toolWith(page([item(), noteItem()]));

    const content = await tool.execute(ctx, tool.parse({}));

    expect(content).toContain(`${FENCE_OPEN}\nDeploy pipeline status green\n${FENCE_CLOSE}`);
    expect(content).toContain(`${FENCE_OPEN}\nreplay-budget project replay budget\n${FENCE_CLOSE}`);
  });

  it('lists a note whose index line is missing without inventing one', async () => {
    const { tool } = toolWith(page([noteItem({ description: undefined })]));

    const content = await tool.execute(ctx, tool.parse({}));

    expect(content).toContain(`${FENCE_OPEN}\nreplay-budget project\n${FENCE_CLOSE}`);
  });
});

/** The tool under test, with the service's one item answer stubbed; null is every not-found case at once. */
function getToolWith(answer: MemoryItem | null) {
  const getMemoryItem = vi.fn(async () => answer);
  return { getMemoryItem, tool: getMemoryTool({ getMemoryItem } as unknown as MemoryGovernanceService) };
}

describe('koda_get_memory (memory-notes US-002)', () => {
  it('AC-12: the catalog pins the descriptor, its closed schema and the id bound', () => {
    const descriptor = KNOWLEDGE_TOOL_DESCRIPTORS.find((entry) => entry.name === 'koda_get_memory');
    const schema = descriptor?.inputSchema as {
      required?: string[]; additionalProperties?: unknown; properties?: Record<string, Record<string, unknown>>;
    };

    expect(descriptor?.name).toBe('koda_get_memory');
    expect(schema.required).toEqual(['id']);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties?.['id']).toMatchObject({ type: 'string', minLength: 1, maxLength: 64 });
    expect(getMemoryTool(stubMemory).key).toBe('memory.read');
    expect(getMemoryTool(stubMemory).descriptor).toBe(descriptor);
  });

  it('AC-12: the parser takes an id of 1 to 64 characters and refuses anything else', () => {
    const tool = getMemoryTool(stubMemory);

    expect(tool.parse({ id: 'note-1' })).toEqual({ id: 'note-1' });
    expect(tool.parse({ id: 'a' })).toEqual({ id: 'a' });
    expect(tool.parse({ id: 'a'.repeat(64) })).toEqual({ id: 'a'.repeat(64) });
    for (const input of [{}, { id: '' }, { id: 'a'.repeat(65) }, { id: 7 }, null, 'note-1']) {
      expect(reasonOf(() => tool.parse(input)), JSON.stringify(input)).toBe('id');
    }
  });

  it('AC-13: reads the id through the service, scoped to the thread project', async () => {
    const { getMemoryItem, tool } = getToolWith(noteItem());

    await tool.execute(ctx, tool.parse({ id: 'note-1' }));

    expect(getMemoryItem).toHaveBeenCalledExactlyOnceWith('project-1', 'note-1', CTX_OWNER);
  });

  it('AC-13: an active note answers its header, the fenced index line and the fenced body', async () => {
    const { tool } = getToolWith(noteItem({ object: 'Budget stays 2,048 MiB.' }));

    const content = await tool.execute(ctx, tool.parse({ id: 'note-1' }));

    const [header, ...rest] = content.split('\n');
    expect(header).toBe('memory:note-1 NOTE active confidence 0.90 updated 2026-10-15T00:00:00.000Z scope project');
    expect(header?.startsWith('memory:note-1 NOTE active')).toBe(true);
    expect(rest).toEqual([
      FENCE_OPEN, 'replay budget', FENCE_CLOSE,
      FENCE_OPEN, 'Budget stays 2,048 MiB.', FENCE_CLOSE,
    ]);
  });

  it('AC-13: a triple answers its header and its value, with no index line to fence', async () => {
    const { tool } = getToolWith(item({ id: 'mem-2' }));

    const content = await tool.execute(ctx, tool.parse({ id: 'mem-2' }));

    // The header names the triple, so the fenced value is the item's body alone.
    expect(content.split('\n')).toEqual([
      'memory:mem-2 FACT active confidence 0.90 updated 2026-10-15T00:00:00.000Z scope project',
      FENCE_OPEN, 'green', FENCE_CLOSE,
    ]);
  });

  it('AC-14: an id the service does not answer is memory item not found, never an error', async () => {
    // The service is where "another project", "soft-deleted" and "no such id" become the same null answer.
    for (const id of ['foreign-1', 'deleted-1', 'missing-1']) {
      const { getMemoryItem, tool } = getToolWith(null);

      expect(await tool.execute(ctx, tool.parse({ id }))).toBe('memory item not found');
      expect(getMemoryItem).toHaveBeenCalledWith('project-1', id, CTX_OWNER);
    }
  });
});

// ---------------------------------------------------------------------------
// memory-notes US-005 — a user-scoped note is read by its owner alone
// ---------------------------------------------------------------------------

/** A user-scoped note: no project of its own, keyed on `<ownerType>:<ownerId>`. */
const userNoteItem = (over: Partial<MemoryItem> = {}): MemoryItem =>
  noteItem({
    projectId: null, scope: 'user', ownerType: 'AGENT', ownerId: 'dev-1', ownerKey: 'AGENT:dev-1',
    object: 'Prefers small commits with a test each.', description: 'working agreements', ...over,
  });

/** The real governance service, with the row the repository answers — the tool→service→repository path. */
const governanceWith = (row: MemoryItem | null): MemoryGovernanceService =>
  new MemoryGovernanceService({ findById: vi.fn(async () => row) } as unknown as PrismaMemoryItemRepository);

describe('koda_get_memory user scope (memory-notes US-005)', () => {
  it('AC-10: a note of the caller answers its header tagged scope user and its fenced body', async () => {
    const tool = getMemoryTool(governanceWith(userNoteItem()));

    const content = await tool.execute(ctx, tool.parse({ id: 'note-1' }));

    const [header, ...rest] = content.split('\n');
    expect(header.endsWith('scope user')).toBe(true);
    expect(header.startsWith('memory:note-1 NOTE active')).toBe(true);
    expect(rest).toEqual([
      FENCE_OPEN, 'working agreements', FENCE_CLOSE,
      FENCE_OPEN, 'Prefers small commits with a test each.', FENCE_CLOSE,
    ]);
  });

  it('AC-11: another principal\'s user note is memory item not found, and reads nothing of it', async () => {
    // Same id, same shape: only the ownerKey separates the two callers.
    const tool = getMemoryTool(governanceWith(userNoteItem({ ownerId: 'other-agent', ownerKey: 'AGENT:other-agent' })));

    expect(await tool.execute(ctx, tool.parse({ id: 'note-1' }))).toBe('memory item not found');
  });
});

const DAY_MS = 86_400_000;
/** A cursor this module's own encoder produced — the only shape `parse` accepts. */
const CURSOR = encodeTimelineCursor({ createdAt: new Date('2026-10-13T00:00:00.000Z'), id: 'ev-19' });

/** A timeline event with every field the tool reads spelled out. */
const event = (over: Partial<TimelineEvent> = {}): TimelineEvent => ({
  id: 'ev-1',
  eventType: 'ticket_event',
  actorId: 'dev-1',
  action: 'TICKET_CREATED',
  ticketId: 'ticket-3',
  createdAt: new Date('2026-10-14T00:00:00.000Z'),
  actorName: null,
  ticketRef: null,
  ticketTitle: null,
  statusChange: null,
  ...over,
});

/** The tool under test, with the timeline answer and the ticket reads stubbed. */
function timelineWith(answer: TimelineResponse, refs: Record<string, string> = {}) {
  const getProjectTimeline = vi.fn(async () => answer);
  const findRefsByIds = vi.fn(async () => new Map(Object.entries(refs)));
  const findByRef = vi.fn();
  const tool = timelineTool({
    timeline: { getProjectTimeline } as unknown as TimelineService,
    tickets: { findByRef, findRefsByIds } as unknown as TicketsService,
  });
  return { getProjectTimeline, findRefsByIds, findByRef, tool };
}

describe('koda_timeline parse (US-005)', () => {
  const tool = timelineTool({ timeline: stubTimeline, tickets: stubTickets });

  it('AC-12: the parser refuses each invalid field with its own reason', () => {
    const cases: Array<[string, unknown, string]> = [
      ['a lowercase ref', { ticket: 'sb-3' }, 'ticket'],
      ['a ref with no number', { ticket: 'WEB' }, 'ticket'],
      ['a ref with a leading zero', { ticket: 'WEB-03' }, 'ticket'],
      ['days 0', { days: 0 }, 'days'],
      ['days 91', { days: 91 }, 'days'],
      ['a fractional days', { days: 1.5 }, 'days'],
      ['an empty eventTypes', { eventTypes: [] }, 'eventTypes'],
      ['an unknown event type', { eventTypes: ['other'] }, 'eventTypes'],
      ['a non-array eventTypes', { eventTypes: 'ticket_event' }, 'eventTypes'],
      ['an empty cursor', { cursor: '' }, 'cursor'],
      ['a 201-character cursor', { cursor: 'x'.repeat(201) }, 'cursor'],
      ['a cursor this module never made', { cursor: 'not-a-cursor' }, 'cursor'],
    ];
    for (const [label, input, reason] of cases) expect(reasonOf(() => tool.parse(input)), label).toBe(reason);
  });

  it('keeps the filters it was given and defaults days to 7', () => {
    expect(tool.parse({ ticket: 'WEB-3', eventTypes: ['agent_event', 'decision_event'], days: 30, cursor: CURSOR })).toEqual({
      ticket: 'WEB-3',
      eventTypes: ['agent_event', 'decision_event'],
      days: 30,
      cursor: CURSOR,
    });
    expect(tool.parse({})).toEqual({ ticket: undefined, eventTypes: undefined, days: 7, cursor: undefined });
    expect(tool.parse(null)).toEqual({ ticket: undefined, eventTypes: undefined, days: 7, cursor: undefined });
    // The window bounds are inclusive: 1 and 90 are both usable.
    expect(tool.parse({ days: 1 })).toMatchObject({ days: 1 });
    expect(tool.parse({ days: 90 })).toMatchObject({ days: 90 });
    for (const eventType of ['ticket_event', 'agent_event', 'decision_event']) {
      expect(tool.parse({ eventTypes: [eventType] })).toMatchObject({ eventTypes: [eventType] });
    }
  });
});

describe('koda_timeline execute (US-005)', () => {
  it('asks the service for the thread project over the last 7 days, one page of 20', async () => {
    const { tool, getProjectTimeline } = timelineWith({ events: [] });

    await tool.execute(ctx, tool.parse({}));

    expect(getProjectTimeline).toHaveBeenCalledTimes(1);
    expect(getProjectTimeline).toHaveBeenCalledWith({
      projectId: 'project-1',
      from: new Date(ctx.now.getTime() - 7 * DAY_MS),
      limit: 20,
    });
  });

  it('AC-2: days moves the window the service is asked for', async () => {
    const { tool, getProjectTimeline } = timelineWith({ events: [] });

    await tool.execute(ctx, tool.parse({ days: 10 }));

    expect(getProjectTimeline).toHaveBeenCalledWith({
      projectId: 'project-1',
      from: new Date(ctx.now.getTime() - 10 * DAY_MS),
      limit: 20,
    });
  });

  it('AC-1: an event names its resolved ref and web path on the header line, then fences the action', async () => {
    const { tool, findRefsByIds } = timelineWith(
      { events: [event({ createdAt: new Date('2026-10-14T06:00:00.000Z'), action: 'TICKET_CREATED' })] },
      { 'ticket-3': 'WEB-3' },
    );

    const content = await tool.execute(ctx, tool.parse({}));

    expect(content).toBe(
      [
        '2026-10-14T06:00:00.000Z ticket_event WEB-3 /web/tickets/WEB-3',
        FENCE_OPEN,
        'TICKET_CREATED',
        FENCE_CLOSE,
      ].join('\n'),
    );
    // AC-13: every ticket of the page is resolved by one project-scoped read.
    expect(findRefsByIds).toHaveBeenCalledTimes(1);
    expect(findRefsByIds).toHaveBeenCalledWith('project-1', ['ticket-3']);
  });

  it('AC-10: an event whose ticket is not resolved is emitted without a ref or a path', async () => {
    const { tool } = timelineWith({ events: [event({ action: 'TICKET_DELETED' })] });

    const lines = (await tool.execute(ctx, tool.parse({}))).split('\n');

    expect(lines).toEqual([
      '2026-10-14T00:00:00.000Z ticket_event',
      FENCE_OPEN,
      'TICKET_DELETED',
      FENCE_CLOSE,
    ]);
  });

  it('resolves the page in one call, deduplicated, and never asks for an id of no event', async () => {
    const events = [
      event({ id: 'a' }),
      event({ id: 'b' }),
      event({ id: 'c', ticketId: 'ticket-9' }),
      event({ id: 'd', ticketId: undefined, eventType: 'agent_event' }),
    ];
    const { tool, findRefsByIds } = timelineWith({ events });

    await tool.execute(ctx, tool.parse({}));

    expect(findRefsByIds).toHaveBeenCalledTimes(1);
    expect(findRefsByIds).toHaveBeenCalledWith('project-1', ['ticket-3', 'ticket-9']);
  });

  it('emits no ref for a page of events without tickets, and still reads no refs', async () => {
    const events = [event({ id: 'a', eventType: 'agent_event', ticketId: undefined }), event({ id: 'b', eventType: 'decision_event', ticketId: undefined })];
    const { tool, findRefsByIds } = timelineWith({ events });

    const lines = (await tool.execute(ctx, tool.parse({}))).split('\n');

    expect(lines).toEqual([
      '2026-10-14T00:00:00.000Z agent_event',
      FENCE_OPEN,
      'TICKET_CREATED',
      FENCE_CLOSE,
      '2026-10-14T00:00:00.000Z decision_event',
      FENCE_OPEN,
      'TICKET_CREATED',
      FENCE_CLOSE,
    ]);
    expect(findRefsByIds).not.toHaveBeenCalled();
  });

  it('AC-6: eventTypes narrows the tables the service reads', async () => {
    const { tool, getProjectTimeline } = timelineWith({ events: [] });

    await tool.execute(ctx, tool.parse({ eventTypes: ['decision_event'] }));

    expect(getProjectTimeline).toHaveBeenCalledWith({
      projectId: 'project-1',
      eventTypes: ['decision_event'],
      from: new Date(ctx.now.getTime() - 7 * DAY_MS),
      limit: 20,
    });
  });

  it('AC-3: ticket resolves through findByRef first, and the service then reads that ticket only', async () => {
    const { tool, getProjectTimeline, findByRef, findRefsByIds } = timelineWith(
      { events: [event()] },
      { 'ticket-3': 'WEB-3' },
    );
    findByRef.mockResolvedValue({ id: 'ticket-3', ref: 'WEB-3' });

    await tool.execute(ctx, tool.parse({ ticket: 'WEB-3', eventTypes: ['ticket_event'] }));

    expect(findByRef).toHaveBeenCalledWith('web', 'WEB-3');
    expect(getProjectTimeline).toHaveBeenCalledWith({
      projectId: 'project-1',
      ticketId: 'ticket-3',
      eventTypes: ['ticket_event'],
      from: new Date(ctx.now.getTime() - 7 * DAY_MS),
      limit: 20,
    });
    // The header line is what proves the ref of the event's own ticket, not of the input ref.
    expect(findRefsByIds).toHaveBeenCalledWith('project-1', ['ticket-3']);
  });

  it('AC-4/AC-5: a missing or foreign ref propagates the service refusal the executor answers as not_found', async () => {
    const { tool, findByRef, getProjectTimeline } = timelineWith({ events: [] });
    const refusal = new NotFoundAppException({}, 'tickets');
    findByRef.mockRejectedValue(refusal);

    await expect(tool.execute(ctx, tool.parse({ ticket: 'OPS-1' }))).rejects.toBe(refusal);
    expect(getProjectTimeline).not.toHaveBeenCalled();
  });

  it('AC-8: a full page ends with the cursor line, and the next call passes that cursor back', async () => {
    const events = Array.from({ length: 20 }, (_, index) =>
      event({ id: `ev-${index}`, createdAt: new Date(ctx.now.getTime() - (index + 1) * 60_000) }),
    );
    const { tool, getProjectTimeline } = timelineWith({ events, nextCursor: CURSOR }, { 'ticket-3': 'WEB-3' });

    const content = await tool.execute(ctx, tool.parse({}));

    expect(content.split('\n').filter((line) => line.endsWith('ticket_event WEB-3 /web/tickets/WEB-3'))).toHaveLength(20);
    expect(content.split('\n').at(-1)).toBe(`more: call koda_timeline with cursor ${CURSOR}`);

    await tool.execute(ctx, tool.parse({ cursor: CURSOR }));

    expect(getProjectTimeline).toHaveBeenLastCalledWith({
      projectId: 'project-1',
      from: new Date(ctx.now.getTime() - 7 * DAY_MS),
      limit: 20,
      cursor: CURSOR,
    });
  });

  it('AC-11: an empty page answers the single line no events, without a ref read', async () => {
    const { tool, findRefsByIds, getProjectTimeline } = timelineWith({ events: [] });

    expect(await tool.execute(ctx, tool.parse({}))).toBe('no events');
    expect(getProjectTimeline).toHaveBeenCalledTimes(1);
    expect(findRefsByIds).not.toHaveBeenCalled();
  });
});

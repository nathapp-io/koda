import { mockAuditRecorder, mockPermissionService } from '../../../common/test-helpers/global-stubs.module';
import { Prisma } from '../../../generated/prisma/client';
import { ThreadEventBus } from '../../../live/thread-event-bus';
import { PrismaChatThreadRepository } from '../prisma-chat-thread.repository';
import { PrismaThreadIngestRepository, todoListOf } from './prisma-thread-ingest.repository';
import type { TodoListThreadLine } from './thread-line';

/**
 * thread-todo US-003: the `todo_list` fold seam and the `todos` mapping every thread read goes through. The DB-backed
 * side (a batch's fold, its live event and the two GET routes) is `test/integration/fleet/thread-todos.integration.spec.ts`.
 */
const AT = '2026-12-05T08:00:00.000Z';
const LATER = '2026-12-05T09:30:00.000Z';

const ITEMS: TodoListThreadLine['items'] = [
  { text: 'Fix the parser', status: 'in_progress' },
  { text: 'Ship the panel', status: 'pending' },
];

const line = (over: Partial<TodoListThreadLine> = {}): TodoListThreadLine => ({
  type: 'todo_list', source: 'tool', items: ITEMS, at: AT, ...over,
});

/** A thread row as Prisma returns it, with the `todos` column the story adds and every field `mapThread` reads. */
const threadRow = (over: Record<string, unknown> = {}) => ({
  id: 'T', projectId: 'P', kind: 'REPO', repoId: 'R', baseRef: 'trunk', feature: 'f', title: 'x', createdById: 'U', runnerId: null,
  backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: { toString: () => '5' },
  costUsd: { toString: () => '0' }, tokens: null, specPath: 's', pendingQuestion: null, session: null,
  lastActivityAt: new Date(0), createdAt: new Date(0), todos: null, ...over,
});

/** The repository's thread mapping, driven through `get()` with a stub Prisma row. */
function repoOfThreadRow(row: Record<string, unknown>): PrismaChatThreadRepository {
  const prisma = {
    client: {
      chatThread: { findFirst: vi.fn(async () => row) },
      fleetJob: { findFirst: vi.fn(async () => null) },
    },
  } as never;
  return new PrismaChatThreadRepository(
    prisma, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    mockAuditRecorder, new ThreadEventBus(),
    mockPermissionService,
  );
}

type FoldTodoList = (threadId: string, line: TodoListThreadLine, stale: boolean) => Promise<boolean>;

/** The ingest repository with only the column write the todo fold makes, and its fold seam exposed. */
function foldRepo() {
  const update = vi.fn(async () => ({}));
  const txManager = { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
  const repo = new PrismaThreadIngestRepository(
    { client: { chatThread: { update } } } as never, txManager as never, {} as never, {} as never, {} as never, {} as never,
  );
  const foldTodoList = (repo as unknown as { foldTodoList: FoldTodoList }).foldTodoList.bind(repo);
  return { foldTodoList, update };
}

describe('thread todos mapping (US-003)', () => {
  it('AC-9: maps a stored todos value that is not an object with an items array to null', async () => {
    const thread = await repoOfThreadRow(threadRow({ todos: { items: 'x' } })).get({ kind: 'project', projectId: 'P' }, 'T');

    expect(thread?.todos).toBeNull();
  });

  it.each([
    ['null', null],
    ['a string', 'x'],
    ['an array', [1, 2]],
    ['an object with a non-array items', { items: 1 }],
  ])('AC-9: maps %s to null', async (_label, stored) => {
    const thread = await repoOfThreadRow(threadRow({ todos: stored })).get({ kind: 'project', projectId: 'P' }, 'T');

    expect(thread?.todos).toBeNull();
  });

  it('AC-10: maps a null todos column to null', async () => {
    const thread = await repoOfThreadRow(threadRow({ todos: null })).get({ kind: 'project', projectId: 'P' }, 'T');

    expect(thread?.todos).toBeNull();
  });

  it('reads a stored list through unchanged', async () => {
    const stored = { items: ITEMS, source: 'acp', updatedAt: AT };
    const thread = await repoOfThreadRow(threadRow({ todos: stored })).get({ kind: 'project', projectId: 'P' }, 'T');

    expect(thread?.todos).toEqual(stored);
  });
});

describe('thread todos fold (US-003)', () => {
  it('stamps the line without its own time with the fold time, and keeps the source it came from', () => {
    expect(todoListOf(line({ at: undefined }), LATER)).toEqual({ items: ITEMS, source: 'tool', updatedAt: LATER });
    expect(todoListOf({ type: 'todo_list', source: 'acp', items: ITEMS }, LATER)).toEqual({ items: ITEMS, source: 'acp', updatedAt: LATER });
  });

  it('answers null for a line that lists no item, so the stored list is cleared', () => {
    expect(todoListOf(line({ items: [] }), LATER)).toBeNull();
  });

  it('writes the list with the line\'s own time when the attempt is current', async () => {
    const { foldTodoList, update } = foldRepo();

    await expect(foldTodoList('T', line(), false)).resolves.toBe(true);
    expect(update).toHaveBeenCalledWith({ where: { id: 'T' }, data: { todos: { items: ITEMS, source: 'tool', updatedAt: AT } } });
  });

  it('writes SQL null for an empty list when the attempt is current', async () => {
    const { foldTodoList, update } = foldRepo();

    await expect(foldTodoList('T', line({ items: [] }), false)).resolves.toBe(true);
    expect(update).toHaveBeenCalledWith({ where: { id: 'T' }, data: { todos: Prisma.DbNull } });
  });

  it('changes nothing for a stale attempt, so its batch emits no thread event', async () => {
    const { foldTodoList, update } = foldRepo();

    await expect(foldTodoList('T', line(), true)).resolves.toBe(false);
    expect(update).not.toHaveBeenCalled();
  });
});

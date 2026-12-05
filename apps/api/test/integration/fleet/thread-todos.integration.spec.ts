import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-todo US-003 — the agent's current todo list: the `todo_list` fold into `ChatThread.todos` (current attempt
 * only), the batch's `thread` live event, and the list the thread detail and thread list answer (PG).
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-todos.integration.spec.ts
 */
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { enrollRunner, FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { seedThreadJobFor, ThreadJobSeed } from '../../helpers/thread-fixtures';
import { LogStore, LOG_STORE, logKey } from '../../../src/fleet/logs/log-store';
import { ThreadIngestor } from '../../../src/fleet/threads/ingest/thread-ingestor';
import { PrismaThreadIngestRepository } from '../../../src/fleet/threads/ingest/prisma-thread-ingest.repository';
import { isIgnoredLine, parseThreadLine, type ThreadLine } from '../../../src/fleet/threads/ingest/thread-line';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const ENV = ['FLEET_ARTIFACT_DIR', 'FLEET_THREADS_ENABLED'] as const;
vi.setConfig({ testTimeout: 20_000 });

const AT = '2026-12-05T08:00:00.000Z';
const ITEMS = [
  { text: 'Fix the parser', status: 'in_progress' },
  { text: 'Ship the panel', status: 'pending' },
];
const STORED = { items: ITEMS, source: 'tool', updatedAt: AT };
const OTHER_ITEMS = [{ text: 'Something else', status: 'pending' }];

/** One todo list as the thread DTO answers it. */
interface TodoList { items: Array<{ text: string; status: string }>; source: string; updatedAt: string }

describeIntegration('fleet thread todos (PG, US-003)', () => {
  let app: NathApplication;
  let artifactDir: string | undefined;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env.FLEET_THREADS_ENABLED = 'true';
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-todos-'));
    process.env.FLEET_ARTIFACT_DIR = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'todo-runner');
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { protocolVersion: 4, lastSeenAt: new Date(), enabled: true, capacity: 1 } });
  });
  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      for (const key of ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      if (artifactDir) rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  const ingest = () => app.get(PrismaThreadIngestRepository, { strict: false });
  /** A fresh thread and RUNNING THREAD job held by the shared runner at lease epoch 1. */
  const fresh = (name: string): Promise<ThreadJobSeed> => seedThreadJobFor(prisma, world, runner, { feature: name });
  /** The line as the parser (US-002) yields it — the fold never sees a hand-built line. */
  const parse = (raw: object): ThreadLine => {
    const parsed = parseThreadLine(JSON.stringify(raw));
    if ('bad' in parsed || isIgnoredLine(parsed)) throw new Error(`fixture line did not parse: ${JSON.stringify(raw)}`);
    return parsed;
  };
  /** Folds parsed lines the way the append hook and the boot catch-up do: as the `thread` system component. */
  const foldLines = (s: ThreadJobSeed, lines: object[], leaseEpoch = 1) =>
    withTestActor({ type: 'SYSTEM', id: 'thread' }, () => ingest().fold({
      jobId: s.jobId, leaseEpoch, badLines: 0, endOffset: 1024,
      lines: lines.map((line, i) => ({ line: parse(line), endOffset: (i + 1) * 10 })),
    }));
  /** Appends already-persisted bytes for an attempt without the upload route, then folds them as a catch-up would. */
  const stage = async (jobId: string, lines: object[], epoch = 1): Promise<void> => {
    const key = logKey(jobId, epoch, 'thread');
    const store = app.get<LogStore>(LOG_STORE);
    const body = Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join(''), 'utf8');
    await store.withLock(key, async () => { await store.append(key, await store.size(key), body); });
    await withTestActor({ type: 'SYSTEM', id: 'thread' }, () => app.get(ThreadIngestor).catchUp(jobId, epoch));
  };
  const todosOf = async (s: ThreadJobSeed): Promise<unknown> =>
    (await prisma.chatThread.findUniqueOrThrow({ where: { id: s.threadId }, select: { todos: true } })).todos;
  const endJob = (s: ThreadJobSeed) =>
    prisma.fleetJob.update({ where: { id: s.jobId }, data: { state: 'COMPLETED', finishedAt: new Date() } });
  const todoLine = (over: Record<string, unknown> = {}): object => ({ type: 'todo_list', source: 'tool', items: ITEMS, at: AT, ...over });
  const threadEvents = (events: readonly { type: string }[]) => events.filter((event) => event.type === 'thread');

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-1: ingesting a todo_list line for the current attempt stores the list with the line\'s own time', async () => {
    const s = await fresh('todo-ac1');

    await foldLines(s, [todoLine()]);

    expect(await todosOf(s)).toEqual(STORED);
  });

  it('AC-2: that batch\'s events include one thread event for the thread', async () => {
    const s = await fresh('todo-ac2');

    const result = await foldLines(s, [todoLine()]);

    const events = threadEvents(result.events);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'thread', threadId: s.threadId });
  });

  /**
   * B1: the ACP agent cuts item text at 200 UTF-16 code units, which splits an astral character and leaves a lone high
   * surrogate; PostgreSQL JSONB refuses one. The parser replaces it, so one such item cannot fail the fold.
   */
  const SPLIT_TEXT = `${'a'.repeat(199)}😀`.slice(0, 200);
  const SPLIT_STORED = `${'a'.repeat(199)}\uFFFD`;

  it('AC-1: stores item text cut through a surrogate pair as U+FFFD and advances the cursor past it', async () => {
    const s = await fresh('todo-split-surrogate');
    const before = await ingest().readCursor(s.jobId, 1);
    const line = todoLine({ source: 'acp', items: [{ text: SPLIT_TEXT, status: 'pending' }] });

    await stage(s.jobId, [line]);

    const stored = await todosOf(s) as { items: Array<{ text: string }> };
    expect(stored.items).toEqual([{ text: SPLIT_STORED, status: 'pending' }]);
    const cursor = await ingest().readCursor(s.jobId, 1);
    expect(cursor.skippedLines).toBe(before.skippedLines);
    expect(cursor.offset).toBe(before.offset + Buffer.byteLength(`${JSON.stringify(line)}\n`));
  });

  it('AC-1: folds the valid line after a split-surrogate line in the same batch', async () => {
    const s = await fresh('todo-split-surrogate-next');
    const before = await ingest().readCursor(s.jobId, 1);
    const lines = [
      todoLine({ source: 'acp', items: [{ text: SPLIT_TEXT, status: 'pending' }] }),
      todoLine({ items: OTHER_ITEMS, at: '2026-12-05T09:00:00.000Z' }),
    ];

    await stage(s.jobId, lines);

    expect(await todosOf(s)).toEqual({ items: OTHER_ITEMS, source: 'tool', updatedAt: '2026-12-05T09:00:00.000Z' });
    const cursor = await ingest().readCursor(s.jobId, 1);
    expect(cursor.skippedLines).toBe(before.skippedLines);
    expect(cursor.offset).toBe(before.offset + Buffer.byteLength(lines.map((line) => `${JSON.stringify(line)}\n`).join('')));
  });

  it('AC-3: a later todo_list line with no items clears the stored list', async () => {
    const s = await fresh('todo-ac3');
    await foldLines(s, [todoLine()]);

    await foldLines(s, [todoLine({ items: [], at: '2026-12-05T09:00:00.000Z' })]);

    expect(await todosOf(s)).toBeNull();
  });

  it('AC-4: a todo_list line for a job in a terminal state leaves the stored list unchanged', async () => {
    const s = await fresh('todo-ac4');
    await foldLines(s, [todoLine()]);
    await endJob(s);

    await foldLines(s, [todoLine({ items: OTHER_ITEMS, at: '2026-12-05T09:00:00.000Z' })]);

    expect(await todosOf(s)).toEqual(STORED);
  });

  it('AC-5: a batch whose only line is a todo_list line for a terminal job emits no thread event', async () => {
    const s = await fresh('todo-ac5');
    await endJob(s);

    const result = await foldLines(s, [todoLine()]);

    expect(threadEvents(result.events)).toEqual([]);
    expect(await todosOf(s)).toBeNull();
  });

  it('AC-6: a todo_list line under a lease epoch older than the job\'s leaves the stored list unchanged', async () => {
    const s = await fresh('todo-ac6');
    await foldLines(s, [todoLine()]);
    // A requeue moved the job on; the old attempt's bytes are a replay.
    await prisma.fleetJob.update({ where: { id: s.jobId }, data: { leaseEpoch: 2 } });

    await foldLines(s, [todoLine({ items: OTHER_ITEMS })], 1);

    expect(await todosOf(s)).toEqual(STORED);
  });

  it('AC-7: GET the thread answers the stored list as todos', async () => {
    const s = await fresh('todo-ac7');
    await foldLines(s, [todoLine()]);

    const res = await request(server).get(`/api/projects/web/threads/${s.threadId}`)
      .set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);

    expect(data<{ todos: TodoList }>(res).todos).toEqual(STORED);
  });

  it('AC-8: GET the thread list answers that thread with the same todos list', async () => {
    const s = await fresh('todo-ac8');
    await foldLines(s, [todoLine()]);

    const res = await request(server).get('/api/projects/web/threads?size=100')
      .set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);

    const item = data<{ items: Array<{ id: string; todos: TodoList }> }>(res).items.find((row) => row.id === s.threadId);
    expect(item?.todos).toEqual(STORED);
  });

  /** One malformed `todo_list` line: the parser rejects it, so the fold never sees it. */
  const malformed: Array<[string, object]> = [
    ['an unknown source', { type: 'todo_list', source: 'other', items: [{ text: 'Fix', status: 'pending' }] }],
    ['non-array items', { type: 'todo_list', source: 'tool', items: 'x' }],
    ['a non-object item', { type: 'todo_list', source: 'tool', items: [5] }],
    ['more than 30 items', { type: 'todo_list', source: 'tool', items: Array.from({ length: 31 }, (_, i) => ({ text: `Item ${i}`, status: 'pending' })) }],
    ['an unknown status', { type: 'todo_list', source: 'tool', items: [{ text: 'Fix', status: 'done' }] }],
    ['empty text', { type: 'todo_list', source: 'tool', items: [{ text: '   ', status: 'pending' }] }],
    ['over-long text', { type: 'todo_list', source: 'tool', items: [{ text: 'x'.repeat(201), status: 'pending' }] }],
  ];

  it.each(malformed)('AC-11: one todo_list line with %s raises skippedLines by exactly one', async (_label, bad) => {
    const s = await fresh(`todo-ac11-${_label.replaceAll(' ', '-')}`);
    const before = await ingest().readCursor(s.jobId, 1);

    await stage(s.jobId, [bad]);

    expect((await ingest().readCursor(s.jobId, 1)).skippedLines).toBe(before.skippedLines + 1);
  });

  it.each(malformed)('AC-12: one todo_list line with %s leaves the stored list unchanged', async (_label, bad) => {
    const s = await fresh(`todo-ac12-${_label.replaceAll(' ', '-')}`);
    // Stored through the same log → parse → fold path, so the malformed line below is the batch's only new bytes.
    await stage(s.jobId, [todoLine()]);

    await stage(s.jobId, [bad]);

    expect(await todosOf(s)).toEqual(STORED);
  });
});

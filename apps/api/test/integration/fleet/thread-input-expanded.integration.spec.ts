import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-mcp-composer US-006 — the `input_expanded` fold: the notes the runner reported for one user message's
 * expanded input are stored on that message (and only on a `user` message of the same thread), its `message` live
 * event is published, and every message read answers them (PG).
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-input-expanded.integration.spec.ts
 */
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { enrollRunner, FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { putThreadLines, seedThreadJobFor, ThreadJobSeed } from '../../helpers/thread-fixtures';
import { ThreadIngestor } from '../../../src/fleet/threads/ingest/thread-ingestor';
import { ThreadEventBus } from '../../../src/live/thread-event-bus';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const ENV = ['FLEET_ARTIFACT_DIR', 'FLEET_THREADS_ENABLED'] as const;

const AT = '2026-10-14T01:00:00.000Z';
const PROMPT = { serverId: 'docs', name: 'review' };
const MENTIONS = [
  { ref: 'docs://intro', status: 'ok', note: 'Read the intro page' },
  { ref: 'docs://faq', status: 'error', note: 'The server refused faq' },
];

/** One message as the read route answers it (only the fields these ACs assert). */
interface MessageBody { id: string; seq: number; role: string; inputExpansion: unknown }

describeIntegration('fleet thread input_expanded ingest (PG, US-006)', () => {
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
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-input-expanded-'));
    process.env.FLEET_ARTIFACT_DIR = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'input-expanded-runner');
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

  /** A fresh thread and RUNNING THREAD job held by the shared runner at lease epoch 1, with the given user messages. */
  const fresh = (name: string, pending: string[] = []): Promise<ThreadJobSeed> =>
    seedThreadJobFor(prisma, world, runner, { feature: name, pending });
  /** PUTs lines to a job's `thread` stream at `offset`, through the runner's fence and the post-append hook. */
  const put = (s: ThreadJobSeed, lines: object[], offset = 0) =>
    putThreadLines(server, s.runnerKey, { id: s.jobId }, lines.map((line) => JSON.stringify(line)), offset);
  const expanded = (messageId: string, over: Record<string, unknown> = {}): object =>
    ({ type: 'input_expanded', at: AT, messageId, mentions: MENTIONS, ...over });
  /** The line's notes exactly as the runner wrote them: what the fold must store. */
  const NOTES = { mentions: MENTIONS };
  const WITH_PROMPT = { prompt: PROMPT, mentions: MENTIONS };
  const messageById = (id: string) => prisma.chatMessage.findUniqueOrThrow({ where: { id }, select: { id: true, inputExpansion: true } });
  const userMessageOf = async (threadId: string): Promise<{ id: string }> =>
    prisma.chatMessage.findFirstOrThrow({ where: { threadId, role: 'user' }, orderBy: { seq: 'asc' }, select: { id: true } });
  /** The thread's messages as the read route answers them, through the viewer's token. */
  const readMessages = async (threadId: string): Promise<MessageBody[]> => {
    const res = await request(server).get(`/api/projects/web/threads/${threadId}/messages`)
      .set('Authorization', `Bearer ${world.tokens.viewer}`).expect(200);
    return (res.body.data as { items: MessageBody[] }).items;
  };
  const published = async (run: () => Promise<unknown>): Promise<Array<{ type: string; threadId: string; messageId?: string }>> => {
    const ingestor = app.get(ThreadIngestor) as unknown as { events: ThreadEventBus };
    const publish = vi.spyOn(ingestor.events, 'publish');
    try {
      await run();
      return publish.mock.calls.map(([event]) => event as { type: string; threadId: string; messageId?: string });
    } finally {
      publish.mockRestore();
    }
  };

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('US-006 AC-7: ingesting an input_expanded line naming a user message stores its prompt and mentions', async () => {
    const s = await fresh('us006-ac7', ['what does the intro say?']);
    const message = await userMessageOf(s.threadId);

    await put(s, [expanded(message.id, { prompt: PROMPT })]);

    expect((await messageById(message.id)).inputExpansion).toEqual(WITH_PROMPT);
  });

  it('US-006 AC-7: stores the notes of a line that carries mentions only, in the runner\'s order', async () => {
    const s = await fresh('us006-ac7-mentions', ['expand the mentions']);
    const message = await userMessageOf(s.threadId);

    await put(s, [expanded(message.id)]);

    expect((await messageById(message.id)).inputExpansion).toEqual(NOTES);
  });

  it('US-006 AC-8: ingesting an input_expanded line naming an assistant message leaves its inputExpansion null', async () => {
    const s = await fresh('us006-ac8', ['pending user text']);
    const user = await userMessageOf(s.threadId);
    const size = await put(s, [{ type: 'turn_start', turnId: 't1' }]);
    const assistant = await prisma.chatMessage.findFirstOrThrow({ where: { threadId: s.threadId, role: 'assistant' }, select: { id: true } });

    // One batch: the user message takes its notes, the assistant message it was expanded into does not.
    await put(s, [expanded(user.id), expanded(assistant.id)], size);

    expect((await messageById(assistant.id)).inputExpansion).toBeNull();
    expect((await messageById(user.id)).inputExpansion).toEqual(NOTES);
  });

  it('US-006 AC-9: ingesting an input_expanded line naming another thread\'s message leaves that message\'s inputExpansion null', async () => {
    const other = await fresh('us006-ac9-other', ['another thread\'s prompt']);
    const foreign = await userMessageOf(other.threadId);
    const s = await fresh('us006-ac9', ['this thread\'s prompt']);
    const own = await userMessageOf(s.threadId);

    // The job's own message takes its notes; the other thread's message, named by the same batch, stays untouched.
    await put(s, [expanded(foreign.id, { prompt: PROMPT }), expanded(own.id)]);

    expect((await messageById(foreign.id)).inputExpansion).toBeNull();
    expect((await messageById(own.id)).inputExpansion).toEqual(NOTES);
  });

  it('US-006 AC-10: ingesting an input_expanded line publishes one message live event naming that message id', async () => {
    const s = await fresh('us006-ac10', ['annotate me']);
    const message = await userMessageOf(s.threadId);

    const events = await published(() => put(s, [expanded(message.id, { prompt: PROMPT })]));

    const messageEvents = events.filter((event) => event.type === 'message' && event.threadId === s.threadId);
    expect(messageEvents).toHaveLength(1);
    expect(messageEvents[0]?.messageId).toBe(message.id);
  });

  it('US-006 AC-11: GET of the thread\'s messages answers the stored inputExpansion on the expanded message', async () => {
    const s = await fresh('us006-ac11', ['what does the intro say?']);
    const message = await userMessageOf(s.threadId);
    await put(s, [expanded(message.id, { prompt: PROMPT })]);
    const stored = (await messageById(message.id)).inputExpansion;

    const body = await readMessages(s.threadId);

    expect(stored).toEqual(WITH_PROMPT);
    expect(body.find(({ id }) => id === message.id)?.inputExpansion).toEqual(stored);
  });

  it('US-006 AC-11: GET answers a mentions-only line\'s notes as well, with no prompt on the value', async () => {
    const s = await fresh('us006-ac11-mentions', ['annotate me with mentions']);
    const message = await userMessageOf(s.threadId);

    await put(s, [expanded(message.id)]);

    expect((await readMessages(s.threadId)).find(({ id }) => id === message.id)?.inputExpansion).toEqual(NOTES);
  });

  it('US-006 AC-12: GET of the thread\'s messages answers inputExpansion null on a message no line ever named', async () => {
    const s = await fresh('us006-ac12', ['never expanded', 'expanded']);
    const [named, unnamed] = await prisma.chatMessage.findMany({
      where: { threadId: s.threadId, role: 'user' }, orderBy: { seq: 'asc' }, select: { id: true },
    });
    await put(s, [expanded(named.id), { type: 'turn_start', turnId: 't1' }]);
    const assistant = await prisma.chatMessage.findFirstOrThrow({ where: { threadId: s.threadId, role: 'assistant' }, select: { id: true } });

    const body = await readMessages(s.threadId);

    // The same response distinguishes the three: the named message carries its notes, the others answer null.
    expect(body.find(({ id }) => id === named.id)?.inputExpansion).toEqual(NOTES);
    expect(body.find(({ id }) => id === unnamed.id)?.inputExpansion).toBeNull();
    expect(body.find(({ id }) => id === assistant.id)?.inputExpansion).toBeNull();
  });

  it('US-006 AC-12: a message stored before the column existed reads as inputExpansion null', async () => {
    const s = await fresh('us006-ac12-legacy', ['written by an older runner']);
    const legacy = await userMessageOf(s.threadId);
    // The column's default: a row no `input_expanded` line named, exactly as every pre-migration row looks.
    await prisma.chatMessage.update({ where: { id: legacy.id }, data: { inputExpansion: null } });

    expect((await readMessages(s.threadId)).find(({ id }) => id === legacy.id)?.inputExpansion).toBeNull();
  });
});

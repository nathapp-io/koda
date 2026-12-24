import { canRunDbTests } from '../../helpers/test-environment';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FLEET_CAPS, insertRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { seedThreadJobFor, type ThreadJobSeed } from '../../helpers/thread-fixtures';
import { PrismaThreadIngestRepository } from '../../../src/fleet/threads/ingest/prisma-thread-ingest.repository';
import { isIgnoredLine, parseThreadLine, type ThreadLine } from '../../../src/fleet/threads/ingest/thread-line';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
type TimedMessage = { firstTextAt: string | null; turnEndedAt: string | null };
function assertIsoTimings(message: TimedMessage | undefined): asserts message is { firstTextAt: string; turnEndedAt: string } {
  if (!message || typeof message.firstTextAt !== 'string' || typeof message.turnEndedAt !== 'string') {
    throw new Error('Expected both turn timing values to be present');
  }
  expect(new Date(message.firstTextAt).toISOString()).toBe(message.firstTextAt);
  expect(new Date(message.turnEndedAt).toISOString()).toBe(message.turnEndedAt);
}

describeIntegration('thread turn timing message listings (PG, US-001)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  let artifactDir: string;
  let sequence = 0;
  const oldArtifactDir = process.env['FLEET_ARTIFACT_DIR'];
  const oldThreadsEnabled = process.env['FLEET_THREADS_ENABLED'];
  const auth = () => ({ Authorization: `Bearer ${world.tokens.dev}` });
  const projectThread = () => seedThreadJobFor(prisma, world, runner, { kind: 'PROJECT', feature: `timing-${++sequence}` });
  const workspaceThread = () => seedThreadJobFor(prisma, world, runner, { kind: 'WORKSPACE', feature: `timing-${++sequence}` });
  const foldLines = (seed: ThreadJobSeed, lines: object[]) => {
    const parsed: ThreadLine[] = lines.map((raw) => {
      const line = parseThreadLine(JSON.stringify(raw));
      if ('bad' in line || isIgnoredLine(line)) throw new Error(`invalid timing line: ${JSON.stringify(raw)}`);
      return line;
    });
    return withTestActor({ type: 'SYSTEM', id: 'thread' }, () => app.get(PrismaThreadIngestRepository, { strict: false }).fold({
      jobId: seed.jobId, leaseEpoch: 1, badLines: 0, endOffset: 100,
      lines: parsed.map((line, i) => ({ line, endOffset: (i + 1) * 10 })),
    }));
  };
  const addUserMessage = async (threadId: string) => {
    await prisma.chatMessage.create({ data: { threadId, seq: 1, role: 'user', authorUserId: world.ids.dev, content: 'question', status: 'complete' } });
    await prisma.chatThread.update({ where: { id: threadId }, data: { nextSeq: 2 } });
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-timing-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    const { id: runnerId } = await insertRunner(prisma, { capabilities: { ...FLEET_CAPS, projectThreads: true, workspaceThreads: true, threadBackends: { native: ['m1'], acp: [] } }, protocolVersion: 4 });
    runner = { runnerId, apiKey: 'unused' };
  }, 120_000);

  afterAll(async () => {
    try { await app?.close(); } finally {
      if (oldArtifactDir === undefined) delete process.env['FLEET_ARTIFACT_DIR']; else process.env['FLEET_ARTIFACT_DIR'] = oldArtifactDir;
      if (oldThreadsEnabled === undefined) delete process.env['FLEET_THREADS_ENABLED']; else process.env['FLEET_THREADS_ENABLED'] = oldThreadsEnabled;
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  it('AC-9: project listing returns ISO timing values and nulls for untimed assistant and user messages', async () => {
    const thread = await projectThread();
    await addUserMessage(thread.threadId);
    await foldLines(thread, [
      { type: 'turn_start', turnId: 'timed' },
      { type: 'text_delta', turnId: 'timed', round: 1, text: 'answer' },
      { type: 'turn_end', turnId: 'timed', status: 'completed', output: 'answer', usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0 },
      { type: 'turn_start', turnId: 'untimed' },
    ]);
    const response = data<{ items: Array<{ role: string; firstTextAt: string | null; turnEndedAt: string | null }> }>(
      await request(server).get(`/api/projects/web/threads/${thread.threadId}/messages`).set(auth()).expect(200),
    );
    expect(response.items.map(({ role, firstTextAt, turnEndedAt }) => ({ role, firstTextAt, turnEndedAt }))).toMatchObject([
      { role: 'user', firstTextAt: null, turnEndedAt: null },
      { role: 'assistant', firstTextAt: expect.any(String), turnEndedAt: expect.any(String) },
      { role: 'assistant', firstTextAt: null, turnEndedAt: null },
    ]);
    const timed = response.items[1];
    assertIsoTimings(timed);
    expect(Date.parse(timed.firstTextAt)).toBeLessThanOrEqual(Date.parse(timed.turnEndedAt));
  });

  it('AC-10: workspace listing returns ISO timing values', async () => {
    const thread = await workspaceThread();
    await addUserMessage(thread.threadId);
    await foldLines(thread, [
      { type: 'turn_start', turnId: 'workspace-timed' },
      { type: 'text_delta', turnId: 'workspace-timed', round: 1, text: 'answer' },
      { type: 'turn_end', turnId: 'workspace-timed', status: 'completed', output: 'answer', usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0 },
    ]);
    const response = data<{ items: Array<{ role: string; firstTextAt: string | null; turnEndedAt: string | null }> }>(
      await request(server).get(`/api/threads/${thread.threadId}/messages`).set(auth()).expect(200),
    );
    const assistant = response.items.find(({ role }) => role === 'assistant');
    assertIsoTimings(assistant);
  });
});

import { canRunDbTests } from '../../helpers/test-environment';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { enrollRunner, FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { seedThreadJobFor } from '../../helpers/thread-fixtures';
import { PrismaThreadIngestRepository } from '../../../src/fleet/threads/ingest/prisma-thread-ingest.repository';
import { isIgnoredLine, parseThreadLine } from '../../../src/fleet/threads/ingest/thread-line';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const ENV = ['FLEET_ARTIFACT_DIR', 'FLEET_THREADS_ENABLED'] as const;

describeIntegration('thread cost estimate persistence (PG)', () => {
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
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-estimate-'));
    process.env.FLEET_ARTIFACT_DIR = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'estimate-runner');
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { protocolVersion: 4, lastSeenAt: new Date(), enabled: true, capacity: 1 } });
  });
  afterAll(async () => {
    try { await app?.close(); } finally {
      for (const key of ENV) {
        const value = saved[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (artifactDir) rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  const fresh = (feature: string) => seedThreadJobFor(prisma, world, runner, { feature });
  /**
   * Folds parsed lines as the ingestor would. A line is either an object or raw JSON text: a raw string is the only
   * way to write a value `JSON.stringify` cannot (`Infinity` becomes `null`), which the nonfinite-estimate case needs.
   */
  const ingest = async (s: { jobId: string; threadId: string }, lines: (object | string)[]) => {
    const parsed = lines.map((raw) => {
      const line = parseThreadLine(typeof raw === 'string' ? raw : JSON.stringify(raw));
      if ('bad' in line || isIgnoredLine(line)) throw new Error('invalid test line');
      return line;
    });
    await withTestActor({ type: 'SYSTEM', id: 'thread' }, () => app.get(PrismaThreadIngestRepository, { strict: false }).fold({
      jobId: s.jobId, leaseEpoch: 1, badLines: 0, endOffset: parsed.length * 10,
      lines: parsed.map((line, i) => ({ line, endOffset: (i + 1) * 10 })),
    }));
  };
  const assistant = (threadId: string) => prisma.chatMessage.create({
    data: { threadId, seq: 1, jobId: 'unused', turnId: 't1', role: 'assistant', content: 'answer', status: 'complete' },
  });
  const usage = (round: number, estimate?: number, turnId = 't1') => ({
    type: 'usage', turnId, round, inputTokens: 12, outputTokens: 3, cacheRead: 0, cacheWrite: 0,
    costUsd: 0, costSource: 'unpriced', ...(estimate === undefined ? {} : { estimatedCostUsd: estimate }),
    at: new Date().toISOString(),
  });
  /**
   * The same usage line as raw JSON, for a value `JSON.stringify` cannot write: it turns a nonfinite number into
   * `null`, so the nonfinite-estimate case has to spell the number itself (`1e999` parses back to `Infinity`).
   */
  const rawUsage = (round: number, inputTokens: number, estimateJson: string) =>
    `{"type":"usage","turnId":"t1","round":${round},"inputTokens":${inputTokens},"outputTokens":3,` +
    `"cacheRead":0,"cacheWrite":0,"costUsd":0,"costSource":"unpriced","estimatedCostUsd":${estimateJson},` +
    `"at":"${new Date().toISOString()}"}`;

  it('AC-1/2/3/4/5: accumulates estimates without changing cost events or real cost and still folds tokens', async () => {
    const s = await fresh('estimate-accumulate');
    await assistant(s.threadId);
    await ingest(s, [usage(1, 0.0024)]);
    expect((await prisma.chatThread.findUniqueOrThrow({ where: { id: s.threadId } })).estimatedCostUsd?.toString()).toBe('0.0024');
    await ingest(s, [usage(2, 0.0001)]);
    const thread = await prisma.chatThread.findUniqueOrThrow({ where: { id: s.threadId } });
    expect(thread.estimatedCostUsd?.toString()).toBe('0.0025');
    expect(thread.costUsd.toString()).toBe('0');
    expect(thread.tokens).toEqual({ input: 24, output: 6, cacheRead: 0, cacheWrite: 0 });
    expect(await prisma.fleetCostEvent.count({ where: { jobId: s.jobId } })).toBe(0);
  });

  it('AC-6/7/11/12: preserves null or skipped estimates and saturates while advancing the cursor', async () => {
    const s = await fresh('estimate-saturation');
    await assistant(s.threadId);
    await ingest(s, [usage(1)]);
    expect((await prisma.chatThread.findUniqueOrThrow({ where: { id: s.threadId } })).estimatedCostUsd).toBeNull();
    await ingest(s, [usage(2, 0.0024, 'missing-turn')]);
    expect((await prisma.chatThread.findUniqueOrThrow({ where: { id: s.threadId } })).estimatedCostUsd).toBeNull();
    await prisma.chatThread.update({ where: { id: s.threadId }, data: { estimatedCostUsd: 999000 } });
    await ingest(s, [usage(3, 10_000)]);
    expect((await prisma.chatThread.findUniqueOrThrow({ where: { id: s.threadId } })).estimatedCostUsd?.toString()).toBe('999999.999999');
    expect(await app.get(PrismaThreadIngestRepository, { strict: false }).readCursor(s.jobId, 1)).toMatchObject({ offset: 10 });
  });

  it('AC-13: parser-dropped and non-unpriced estimates leave usage lines ingestible and fold token counts', async () => {
    const s = await fresh('estimate-invalid-lines');
    await assistant(s.threadId);
    // A nonfinite estimate cannot be written with `JSON.stringify` (it turns `Infinity` into `null`), so this line is
    // raw JSON: `1e999` parses to `Infinity` and must be dropped while the line's token counts still fold.
    const nonFiniteLine = rawUsage(5, 5, '1e999');
    const invalidLines = [
      { ...usage(1, -1), inputTokens: 1 },
      { ...usage(2, '0.5' as unknown as number), inputTokens: 2 },
      { ...usage(3, 10_000.01), inputTokens: 3 },
      { ...usage(4, 0.25), inputTokens: 4, costSource: 'reported' },
      nonFiniteLine,
    ];

    await ingest(s, invalidLines);

    const thread = await prisma.chatThread.findUniqueOrThrow({ where: { id: s.threadId } });
    expect(thread.tokens).toEqual({ input: 15, output: 15, cacheRead: 0, cacheWrite: 0 });
    expect(thread.estimatedCostUsd).toBeNull();
  });

  it('AC-8/9: thread detail and list expose the estimate as a decimal string', async () => {
    const s = await fresh('estimate-read');
    await prisma.chatThread.update({ where: { id: s.threadId }, data: { estimatedCostUsd: 0.0424 } });
    const slug = (await prisma.project.findUniqueOrThrow({ where: { id: world.projectId } })).slug;
    const detail = await request(server).get(`/api/projects/${slug}/threads/${s.threadId}`).set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);
    expect(detail.body.data.estimatedCostUsd).toBe('0.0424');
    const list = await request(server).get(`/api/projects/${slug}/threads`).set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);
    expect(list.body.data.items.find((item: { id: string }) => item.id === s.threadId)?.estimatedCostUsd).toBe('0.0424');
  });
});

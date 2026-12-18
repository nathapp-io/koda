import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-spec-panel-flow US-003 — the published spec identity and the spec-version read routes (PG).
 *
 * The first half folds `published` lines the way the ingest does (parsed with `parseThreadLine`, then
 * `PrismaThreadIngestRepository.fold`): a line carrying `specSha256` sets the addressed worktree's
 * `publishedSpecSha256` to it, and a line without one clears it. The second half reads stored drafts over
 * HTTP under `projects/:slug/threads/:id/worktrees/:repoId/spec-versions`, with the read rule of
 * `GET /projects/:slug/threads/:id`.
 *
 * Acceptance setup: FLEET_THREADS_ENABLED=true before boot, project `web` with `acme/app` (default branch
 * `trunk`), dev (a developer on web), outsider (no project grant) and the suite's one enrolled runner.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-spec-version-reads.integration.spec.ts
 */
import request from 'supertest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FLEET_CAPS, FleetHttpWorld, enrollRunner, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { seedThreadJobFor, type ThreadJobSeed } from '../../helpers/thread-fixtures';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';
import { PrismaThreadIngestRepository } from '../../../src/fleet/threads/ingest/prisma-thread-ingest.repository';
import { isIgnoredLine, parseThreadLine, type ThreadLine } from '../../../src/fleet/threads/ingest/thread-line';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const ENV = ['FLEET_THREADS_ENABLED'] as const;
vi.setConfig({ testTimeout: 30_000 });

const SHA = '1'.repeat(40);
/** The 64 lowercase hex characters a committed spec's SHA-256 is written as. */
const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);

/** A refusal sentence exactly as `src/i18n/en/<namespace>.json` declares it, with its `{args}` filled in. */
function sentence(key: string, args: Record<string, unknown> = {}): string {
  const [namespace, ...segments] = key.split('.');
  const catalog = JSON.parse(readFileSync(join(__dirname, '../../../src/i18n/en', `${namespace}.json`), 'utf8')) as Record<string, unknown>;
  const value = segments.reduce<unknown>(
    (node, segment) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[segment] : undefined),
    catalog,
  );
  expect(typeof value).toBe('string');
  return (value as string).replace(/\{(\w+)\}/g, (placeholder, name: string) => (name in args ? String(args[name]) : placeholder));
}

/** One stored draft as the list route answers it: four fields, never the content. */
interface VersionEntry { version: number; sha256: string; bytes: number; createdAt: string }
/** One stored draft as the single-version route answers it. */
interface VersionWithContent extends VersionEntry { content: string }

describeIntegration('thread spec version reads (PG, US-003)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  let seq = 0;
  const saved: Record<string, string | undefined> = {};

  const ingest = () => app.get(PrismaThreadIngestRepository, { strict: false });
  const config = () => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
  const auth = (who: keyof FleetHttpWorld['tokens'] = 'dev') => ({ Authorization: `Bearer ${world.tokens[who]}` });

  /** A fresh PROJECT thread with its RUNNING SESSION job, held by the suite's runner at lease epoch 1. */
  const projectThread = (over: { feature?: string } = {}): Promise<ThreadJobSeed> =>
    seedThreadJobFor(prisma, world, runner, { kind: 'PROJECT', ...(over.feature ? { feature: over.feature } : {}) });

  /** One worktree row on a thread. */
  const addWorktree = (threadId: string, repoId: string, feature: string) => prisma.threadWorktree.create({
    data: { threadId, repoId, feature, baseRef: 'trunk', specPath: `.nax/features/${feature}/spec.md` },
  });

  /** A second (or third) repository of the web project. */
  const addRepo = (name: string) => prisma.fleetRepo.create({
    data: {
      projectId: world.projectId, provider: 'github', owner: 'acme', name, defaultBranch: 'trunk',
      githubInstallationId: BigInt(77), createdById: world.ids.root,
    },
  });

  const parse = (raw: object): ThreadLine => {
    const parsed = parseThreadLine(JSON.stringify(raw));
    if ('bad' in parsed || isIgnoredLine(parsed)) throw new Error(`fixture line did not parse: ${JSON.stringify(raw)}`);
    return parsed;
  };

  /** Folds parsed lines the way the append hook does: as the `thread` system component. */
  const foldLines = (seed: ThreadJobSeed, lines: object[]) =>
    withTestActor({ type: 'SYSTEM', id: 'thread' }, () => ingest().fold({
      jobId: seed.jobId, leaseEpoch: 1, badLines: 0, endOffset: 1024,
      lines: lines.map((line, i) => ({ line: parse(line), endOffset: (i + 1) * 10 })),
    }));

  const published = (over: object = {}): object => ({
    type: 'published', sha: SHA, paths: ['.nax/features/f/spec.md'], ignored: [], specPresent: true, ...over,
  });

  const worktreeOn = (threadId: string, repoId: string) =>
    prisma.threadWorktree.findFirstOrThrow({ where: { threadId, repoId } });

  /** Stores one draft row directly, for the read routes to answer. */
  const storeVersion = (worktreeId: string, version: number, content: string, createdAt: Date) =>
    prisma.threadSpecVersion.create({
      data: { worktreeId, version, content, sha256: `sha-of-${content}`, bytes: Buffer.byteLength(content, 'utf8'), createdAt },
    });

  const versionsUrl = (threadId: string, repoId: string) =>
    `/api/projects/web/threads/${threadId}/worktrees/${repoId}/spec-versions`;

  /** A PROJECT thread holding one worktree on `acme/app`, plus that worktree. */
  const threadWithWorktree = async (feature = 'f'): Promise<ThreadJobSeed & { worktreeId: string }> => {
    const seed = await projectThread({ feature });
    const worktree = await addWorktree(seed.threadId, world.repoId, feature);
    return { ...seed, worktreeId: worktree.id };
  };

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env.FLEET_THREADS_ENABLED = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    config().threadsEnabled = true;
    runner = await enrollRunner(server, world.tokens.root, `spec-version-reads-${++seq}`, {
      capabilities: { ...FLEET_CAPS, threadBackends: { native: ['m1'], acp: [] }, threadWrite: true, threadWorktrees: true },
    });
    await prisma.runner.update({
      where: { id: runner.runnerId },
      data: { protocolVersion: 4, enabled: true, lastSeenAt: new Date(), capacity: 1, threadCapacity: 64 },
    });
  }, 60_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      for (const key of ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-2: ingesting a published line with specSha256 sets that worktree\'s publishedSpecSha256 to it', async () => {
    const seed = await threadWithWorktree();

    await foldLines(seed, [published({ repoId: world.repoId, specSha256: H1 })]);

    expect(await worktreeOn(seed.threadId, world.repoId)).toMatchObject({ publishedSpecSha256: H1 });
  });

  it('AC-2: the hash lands on the worktree the line names, not on another one of the same thread', async () => {
    const seed = await projectThread();
    const otherRepo = await addRepo(`other-${++seq}`);
    await addWorktree(seed.threadId, world.repoId, 'f');
    await addWorktree(seed.threadId, otherRepo.id, 'g');

    await foldLines(seed, [published({ repoId: otherRepo.id, specSha256: H2 })]);

    expect(await worktreeOn(seed.threadId, otherRepo.id)).toMatchObject({ publishedSpecSha256: H2 });
    expect(await worktreeOn(seed.threadId, world.repoId)).toMatchObject({ publishedSpecSha256: null });
  });

  it('AC-3: ingesting a published line without specSha256 sets the worktree\'s publishedSpecSha256 to null', async () => {
    const seed = await threadWithWorktree();
    const worktree = await worktreeOn(seed.threadId, world.repoId);
    await prisma.threadWorktree.update({ where: { id: worktree.id }, data: { publishedSpecSha256: H1 } });

    await foldLines(seed, [published({ repoId: world.repoId })]);

    expect(await worktreeOn(seed.threadId, world.repoId)).toMatchObject({ publishedSpecSha256: null });
  });

  it('AC-5: the list route answers versions 2 and 1 in that order, each with version, sha256, bytes and createdAt only', async () => {
    const seed = await threadWithWorktree();
    const first = new Date('2026-01-02T03:04:05.000Z');
    const second = new Date('2026-01-03T03:04:05.000Z');
    await storeVersion(seed.worktreeId, 1, 'spec one', first);
    await storeVersion(seed.worktreeId, 2, 'spec two, longer', second);

    const res = await request(server).get(versionsUrl(seed.threadId, world.repoId)).set(auth()).expect(200);

    const entries = data<VersionEntry[]>(res);
    expect(entries.map((entry) => entry.version)).toEqual([2, 1]);
    for (const entry of entries) expect(Object.keys(entry).sort()).toEqual(['bytes', 'createdAt', 'sha256', 'version']);
    expect(entries[0]).toEqual({
      version: 2, sha256: 'sha-of-spec two, longer', bytes: Buffer.byteLength('spec two, longer', 'utf8'), createdAt: second.toISOString(),
    });
    expect(entries[1]).toEqual({
      version: 1, sha256: 'sha-of-spec one', bytes: Buffer.byteLength('spec one', 'utf8'), createdAt: first.toISOString(),
    });
  });

  it('AC-6: the single-version route answers that version\'s content', async () => {
    const seed = await threadWithWorktree();
    const at = new Date('2026-01-03T03:04:05.000Z');
    await storeVersion(seed.worktreeId, 1, 'spec one', new Date('2026-01-02T03:04:05.000Z'));
    await storeVersion(seed.worktreeId, 2, '# the drafted spec', at);

    const res = await request(server).get(`${versionsUrl(seed.threadId, world.repoId)}/2`).set(auth()).expect(200);

    expect(data<VersionWithContent>(res)).toEqual({
      version: 2, sha256: 'sha-of-# the drafted spec', bytes: Buffer.byteLength('# the drafted spec', 'utf8'),
      createdAt: at.toISOString(), content: '# the drafted spec',
    });
  });

  it('AC-7: an absent version answers 404 threads.specVersionNotFound', async () => {
    const seed = await threadWithWorktree();
    await storeVersion(seed.worktreeId, 1, 'spec one', new Date('2026-01-02T03:04:05.000Z'));

    const res = await request(server).get(`${versionsUrl(seed.threadId, world.repoId)}/9`).set(auth()).expect(404);

    expect(res.body.message).toBe(sentence('threads.specVersionNotFound.404'));
  });

  it('AC-8: a user who cannot read the thread gets the same status as GET threads/:id', async () => {
    const seed = await threadWithWorktree();
    await storeVersion(seed.worktreeId, 1, 'spec one', new Date('2026-01-02T03:04:05.000Z'));

    const thread = await request(server).get(`/api/projects/web/threads/${seed.threadId}`).set(auth('outsider'));
    const versions = await request(server).get(versionsUrl(seed.threadId, world.repoId)).set(auth('outsider'));

    expect(versions.status).toBe(thread.status);
    expect(versions.status).not.toBe(200);
  });

  it('AC-9: GET threads/:id answers each worktree with latestSpecVersion, latestSpecSha256 and publishedSpecSha256', async () => {
    const seed = await threadWithWorktree();
    await prisma.threadWorktree.update({
      where: { id: seed.worktreeId },
      data: { latestSpecVersion: 2, latestSpecSha256: H2, publishedSpecSha256: H1 },
    });

    const res = await request(server).get(`/api/projects/web/threads/${seed.threadId}`).set(auth()).expect(200);

    expect(data<{ worktrees: Array<Record<string, unknown>> }>(res).worktrees).toEqual([
      expect.objectContaining({ repoId: world.repoId, latestSpecVersion: 2, latestSpecSha256: H2, publishedSpecSha256: H1 }),
    ]);
  });

  it('a worktree with no stored draft answers an empty list', async () => {
    const seed = await threadWithWorktree();

    const res = await request(server).get(versionsUrl(seed.threadId, world.repoId)).set(auth()).expect(200);

    expect(data<VersionEntry[]>(res)).toEqual([]);
  });

  it('the list answers every stored draft, past one page of the read, newest first', async () => {
    const seed = await threadWithWorktree();
    // One more than a page of the read: an older draft must not fall off the end of the history.
    const total = 201;
    await prisma.threadSpecVersion.createMany({
      data: Array.from({ length: total }, (_, i) => ({
        worktreeId: seed.worktreeId, version: i + 1, content: `draft ${i + 1}`, sha256: `sha-${i + 1}`,
        bytes: Buffer.byteLength(`draft ${i + 1}`, 'utf8'),
      })),
    });

    const res = await request(server).get(versionsUrl(seed.threadId, world.repoId)).set(auth()).expect(200);

    const entries = data<VersionEntry[]>(res);
    expect(entries).toHaveLength(total);
    expect(entries.map((entry) => entry.version)).toEqual(Array.from({ length: total }, (_, i) => total - i));
    expect(entries[total - 1]).toEqual(expect.objectContaining({ version: 1, sha256: 'sha-1' }));
  });

  it('a repository the thread has no worktree on answers an empty list', async () => {
    const seed = await threadWithWorktree();
    const otherRepo = await addRepo(`stranger-${++seq}`);
    await storeVersion(seed.worktreeId, 1, 'spec one', new Date('2026-01-02T03:04:05.000Z'));

    const res = await request(server).get(versionsUrl(seed.threadId, otherRepo.id)).set(auth()).expect(200);

    expect(data<VersionEntry[]>(res)).toEqual([]);
  });

  it('a repository the thread has no worktree on answers 404 threads.specVersionNotFound for a version', async () => {
    const seed = await threadWithWorktree();
    const otherRepo = await addRepo(`stranger-version-${++seq}`);
    await storeVersion(seed.worktreeId, 1, 'spec one', new Date('2026-01-02T03:04:05.000Z'));

    const res = await request(server).get(`${versionsUrl(seed.threadId, otherRepo.id)}/1`).set(auth()).expect(404);

    expect(res.body.message).toBe(sentence('threads.specVersionNotFound.404'));
  });

  it('a version path parameter that is not a positive integer answers 400 threads.input', async () => {
    const seed = await threadWithWorktree();

    const res = await request(server).get(`${versionsUrl(seed.threadId, world.repoId)}/abc`).set(auth()).expect(400);

    expect(res.body.message).toBe(sentence('threads.input.400', { reason: 'version' }));
  });

  it('a thread of another project answers 404 threads.notFound', async () => {
    const seed = await threadWithWorktree();

    const res = await request(server).get(`/api/projects/ops/threads/${seed.threadId}/worktrees/${world.repoId}/spec-versions`).set(auth('root')).expect(404);

    expect(res.body.message).toBe(sentence('threads.notFound.404'));
  });
});

import { canRunDbTests } from '../../helpers/test-environment';
/**
 * worktree-cleanup US-005 — the archive warning over real HTTP and real Postgres.
 *
 * `POST /api/projects/:slug/threads/:id/archive` refuses (409 `threads.archiveUnpublished`) while one of the thread's
 * worktrees still holds unpublished work — a live checkout with written paths, or a newer uploaded draft than the
 * published spec — and passes with `{ force: true }` (the caller's acknowledgement). A thread whose worktrees have
 * nothing unpublished archives with no body at all, as before. The refusal is localized: en and zh answer their own
 * sentence.
 *
 * Acceptance setup: FLEET_THREADS_ENABLED=true before boot, project `web` with `acme/app`, dev (a developer on web,
 * the creator of every thread here), plus the suite's one enrolled runner (never used — no thread here has a job).
 *
 * Run: cd apps/api && bun run test:db:up &&
 *      bun run test:scoped test/integration/fleet/thread-archive-unpublished.integration.spec.ts
 */
import request from 'supertest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const ENV = ['FLEET_THREADS_ENABLED'] as const;
vi.setConfig({ testTimeout: 30_000 });

/** A refusal sentence exactly as `src/i18n/<locale>/<namespace>.json` declares it. */
function sentence(locale: 'en' | 'zh', key: string): string {
  const [namespace, ...segments] = key.split('.');
  const catalog = JSON.parse(readFileSync(join(__dirname, `../../../src/i18n/${locale}`, `${namespace}.json`), 'utf8')) as Record<string, unknown>;
  const value = segments.reduce<unknown>(
    (node, segment) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[segment] : undefined),
    catalog,
  );
  expect(typeof value).toBe('string');
  return value as string;
}

interface ThreadBody { id: string; status: string }

describeIntegration('thread archive refuses unpublished work (PG, US-005)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let n = 0;
  const saved: Record<string, string | undefined> = {};

  const config = () => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
  const auth = () => ({ Authorization: `Bearer ${world.tokens.dev}` });

  /** A REPO thread created by dev with its one worktree row; `worktree` overrides that row's columns. */
  const threadRow = (worktree: Record<string, unknown> = {}) => {
    const feature = `archive-${++n}`;
    const specPath = `.nax/features/${feature}/spec.md`;
    return prisma.chatThread.create({
      data: {
        projectId: world.projectId, kind: 'REPO', repoId: world.repoId, baseRef: 'trunk', feature,
        title: `Archive ${feature}`, createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' },
        skills: [], specPath, maxCostUsd: '5', costUsd: '0',
        worktrees: { create: { repoId: world.repoId, feature, baseRef: 'trunk', specPath, ...worktree } },
      },
    });
  };

  const archiveUrl = (id: string) => `/api/projects/web/threads/${id}/archive`;
  const reload = (id: string) => prisma.chatThread.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env.FLEET_THREADS_ENABLED = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    config().threadsEnabled = true;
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

  it('AC-5: an unforced archive of a thread whose worktree has written paths answers 409 threads.archiveUnpublished and stays ACTIVE', async () => {
    const thread = await threadRow({ writtenPaths: ['docs/a.md'] });

    const res = await request(server).post(archiveUrl(thread.id)).set(auth()).expect(409);

    expect(res.body).toMatchObject({ ret: 409, message: sentence('en', 'threads.archiveUnpublished.409') });
    expect((await reload(thread.id)).status).toBe('ACTIVE');
    expect((await reload(thread.id)).archivedAt).toBeNull();
  });

  it('AC-6: the same call with { force: true } answers 200 and archives the thread', async () => {
    const thread = await threadRow({ writtenPaths: ['docs/a.md'] });

    const res = await request(server).post(archiveUrl(thread.id)).set(auth()).send({ force: true }).expect(200);

    expect(data<ThreadBody>(res)).toMatchObject({ id: thread.id, status: 'ARCHIVED' });
    expect((await reload(thread.id)).status).toBe('ARCHIVED');
  });

  it('AC-7: the same call with no body archives a thread whose worktrees have no unpublished work', async () => {
    const thread = await threadRow();

    const res = await request(server).post(archiveUrl(thread.id)).set(auth()).expect(200);

    expect(data<ThreadBody>(res)).toMatchObject({ id: thread.id, status: 'ARCHIVED' });
    expect((await reload(thread.id)).status).toBe('ARCHIVED');
  });

  it('a thread whose only fresh draft is the published spec archives with no body', async () => {
    const thread = await threadRow({ latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: 'a'.repeat(64) });

    await request(server).post(archiveUrl(thread.id)).set(auth()).expect(200);

    expect((await reload(thread.id)).status).toBe('ARCHIVED');
  });

  it('a live worktree whose newest draft is not the published spec refuses an unforced archive', async () => {
    const thread = await threadRow({ latestSpecSha256: 'a'.repeat(64), publishedSpecSha256: 'b'.repeat(64) });

    const res = await request(server).post(archiveUrl(thread.id)).set(auth()).expect(409);

    expect(res.body.message).toBe(sentence('en', 'threads.archiveUnpublished.409'));
    expect((await reload(thread.id)).status).toBe('ACTIVE');
  });

  it('a removed worktree with written paths does not refuse the archive', async () => {
    const thread = await threadRow({
      writtenPaths: ['docs/a.md'], removedAt: new Date('2026-10-17T00:00:00.000Z'), removedReason: 'pr_done',
    });

    await request(server).post(archiveUrl(thread.id)).set(auth()).expect(200);

    expect((await reload(thread.id)).status).toBe('ARCHIVED');
  });

  it('AC-10: the 409 answers a Chinese message for zh and an English one for en', async () => {
    const zhThread = await threadRow({ writtenPaths: ['docs/a.md'] });
    const enThread = await threadRow({ writtenPaths: ['docs/a.md'] });

    const zh = await request(server).post(archiveUrl(zhThread.id)).set(auth()).set('Accept-Language', 'zh').expect(409);
    const en = await request(server).post(archiveUrl(enThread.id)).set(auth()).set('Accept-Language', 'en').expect(409);

    expect(zh.body.message).toBe(sentence('zh', 'threads.archiveUnpublished.409'));
    expect(en.body.message).toBe(sentence('en', 'threads.archiveUnpublished.409'));
    expect(zh.body.message).not.toBe(en.body.message);
    expect(zh.body.message).not.toContain('$t(');
  });

  it('a force that is not a boolean answers 400 and leaves the thread ACTIVE', async () => {
    const thread = await threadRow({ writtenPaths: ['docs/a.md'] });

    await request(server).post(archiveUrl(thread.id)).set(auth()).send({ force: 'yes' }).expect(400);
    // Omission is legal; `null` is not — it must not quietly mean "no force" or "force".
    await request(server).post(archiveUrl(thread.id)).set(auth()).send({ force: null }).expect(400);

    expect((await reload(thread.id)).status).toBe('ACTIVE');
  });

  it('a bodyless archive still answers the archived thread detail', async () => {
    const thread = await threadRow();

    const res = await request(server).post(archiveUrl(thread.id)).set(auth()).expect(200);

    expect(data<ThreadBody>(res)).toMatchObject({ id: thread.id, status: 'ARCHIVED' });
  });
});

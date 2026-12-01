import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-web-tools US-002 — project web settings over real HTTP + Postgres (AC-1 .. AC-13).
 *
 * `PATCH /api/projects/:slug` carries the three web fields the settings web card writes
 * (`webEnabled`, `webSearchBackend`, `webSearchBaseUrl`), and `GET /api/projects/:slug` reads them
 * back. The DTO rules answer 400 through the global validation pipe; the cross-field searxng rule
 * (`projects.webSearchBaseUrlNeedsSearxng`) lives in `ProjectsService.update`.
 *
 * One booted application for the whole file: the first registration is the installation's Owner (it
 * holds every key, `project.update` included), and the 403 case is an ordinary `developer` project
 * member. Every test creates the project it patches, so no test reads another's writes.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/projects/project-web-settings.integration.spec.ts
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { createMemberWithToken } from '../../helpers/user-fixtures';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';
import { PrismaProjectRepository } from '../../../src/projects/prisma-project.repository';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const TEST_TIMEOUT_MS = 30_000;

/**
 * A hand-released pause for one in-flight request (review B3), as `password-change.integration.spec.ts`
 * uses. The paused call announces itself, the test does its own work, then releases it. The timeout
 * releases a pause nothing waits for, so a broken test fails its assertions instead of hanging.
 */
const LOCK_BARRIER_TIMEOUT_MS = 5_000;
function pause(): { announce: () => void; arrived: Promise<void>; held: Promise<void>; release: () => void } {
  let announce!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((resolve) => { announce = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const timer = setTimeout(() => release(), LOCK_BARRIER_TIMEOUT_MS);
  return {
    announce,
    arrived,
    held,
    release: () => {
      clearTimeout(timer);
      release();
    },
  };
}

/** `GlobalExceptionsFilter` renders a `ValidationAppException` at `<prefix>.-2`. */
const CODE_VALIDATION = -2;

interface ProjectWebBody {
  slug: string;
  name: string;
  webEnabled: boolean;
  webSearchBackend: string | null;
  webSearchBaseUrl: string | null;
}

/** The message `GlobalExceptionsFilter` renders for `projects.<path>.<code>`. */
function sentence(locale: 'en' | 'zh', path: string, code: number): string {
  const translations = JSON.parse(
    readFileSync(join(__dirname, `../../../src/i18n/${locale}/projects.json`), 'utf8'),
  ) as Record<string, unknown>;
  const key = `${path}.${code}`;
  const node = key
    .split('.')
    .reduce<unknown>(
      (current, segment) =>
        typeof current === 'object' && current !== null
          ? (current as Record<string, unknown>)[segment]
          : undefined,
      translations,
    );
  if (typeof node !== 'string') throw new Error(`projects.${key} is not declared in src/i18n/${locale}/projects.json`);
  return node;
}

describeIntegration('thread-web-tools US-002: project web settings (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  const tokens: Record<string, string> = {};

  const server = () => app.getHttpServer();
  const auth = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });

  /** A fresh project per test: each of these cases owns the row it patches. */
  const createProject = async (slug: string, key: string): Promise<ProjectWebBody> => {
    resetThrottle(app);
    const res = await request(server())
      .post('/api/projects').set(auth('root'))
      .send({ name: slug, slug, key })
      .expect(201);
    return data<ProjectWebBody>(res);
  };

  const patch = (slug: string, body: Record<string, unknown>, who = 'root', locale?: string): request.Test => {
    const call = request(server()).patch(`/api/projects/${slug}`).set(auth(who)).send(body);
    return locale === undefined ? call : call.set('Accept-Language', locale);
  };

  const patchOk = async (slug: string, body: Record<string, unknown>): Promise<ProjectWebBody> =>
    data<ProjectWebBody>(await patch(slug, body).expect(200));

  const storedProject = (slug: string) => db.project.findUniqueOrThrow({ where: { slug } });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);

    // The first registration takes the installation's Owner seat, so root holds every key.
    const root = await request(server())
      .post('/api/auth/register')
      .send({ email: 'root@koda.test', name: 'Root', password: TEST_PASSWORD })
      .expect(201);
    tokens.root = data<{ accessToken: string }>(root).accessToken;

    // A plain member: `developer` holds `*.read` and the ticket writes, never `project.update`.
    resetThrottle(app);
    const member = await createMemberWithToken(server(), db, { email: 'developer@koda.test', name: 'developer' });
    tokens.member = member.token;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
  });

  it('AC-1: a project created through POST answers GET with webEnabled false and both search fields null', async () => {
    await createProject('web-defaults', 'WDF');

    const res = await request(server()).get('/api/projects/web-defaults').set(auth('root')).expect(200);

    expect(data<ProjectWebBody>(res)).toMatchObject({
      webEnabled: false,
      webSearchBackend: null,
      webSearchBaseUrl: null,
    });
  }, TEST_TIMEOUT_MS);

  it("AC-2: PATCH with { webEnabled: true, webSearchBackend: 'tavily' } answers 200 with both stored", async () => {
    await createProject('web-toggle', 'WTG');

    const updated = await patchOk('web-toggle', { webEnabled: true, webSearchBackend: 'tavily' });

    expect(updated).toMatchObject({ webEnabled: true, webSearchBackend: 'tavily' });
    expect(await storedProject('web-toggle')).toMatchObject({ webEnabled: true, webSearchBackend: 'tavily' });
  }, TEST_TIMEOUT_MS);

  it('AC-3: PATCH with searxng and a private-host base URL answers 200 with that URL', async () => {
    await createProject('web-searxng', 'WSX');

    const updated = await patchOk('web-searxng', {
      webSearchBackend: 'searxng',
      webSearchBaseUrl: 'http://searx.lan:8080',
    });

    expect(updated).toMatchObject({
      webSearchBackend: 'searxng',
      webSearchBaseUrl: 'http://searx.lan:8080',
    });
    expect(await storedProject('web-searxng')).toMatchObject({
      webSearchBaseUrl: 'http://searx.lan:8080',
    });
  }, TEST_TIMEOUT_MS);

  it("AC-4: PATCH with webSearchBackend 'google' answers 400 common.validation.isIn", async () => {
    await createProject('web-unknown-backend', 'WUB');

    const res = await patch('web-unknown-backend', { webSearchBackend: 'google' }).expect(400);

    expect(res.body.message).toBe('Must be one of the allowed values');
    expect(await storedProject('web-unknown-backend')).toMatchObject({ webSearchBackend: null });
  }, TEST_TIMEOUT_MS);

  it('AC-5: PATCH with an ftp base URL answers 400 common.validation.isUrl', async () => {
    await createProject('web-ftp-url', 'WFU');

    const res = await patch('web-ftp-url', {
      webSearchBackend: 'searxng',
      webSearchBaseUrl: 'ftp://searx.lan',
    }).expect(400);

    expect(res.body.message).toBe('Must be a valid URL');
    expect(await storedProject('web-ftp-url')).toMatchObject({ webSearchBaseUrl: null });
  }, TEST_TIMEOUT_MS);

  // Review B2: the runner's `cleanThreadWeb` needs an absolute http(s) URL, so a schemeless host the
  // pipe accepted was stored and then refused on every placement — the native thread never opened.
  it('AC-5: PATCH with a schemeless base URL answers 400 common.validation.isUrl', async () => {
    await createProject('web-schemeless-url', 'WSL');

    const res = await patch('web-schemeless-url', {
      webSearchBackend: 'searxng',
      webSearchBaseUrl: 'searx.lan:8080',
    }).expect(400);

    expect(res.body.message).toBe('Must be a valid URL');
    expect(await storedProject('web-schemeless-url')).toMatchObject({ webSearchBaseUrl: null });
  }, TEST_TIMEOUT_MS);

  it('AC-6: PATCH with a 2049-character https base URL answers 400', async () => {
    await createProject('web-long-url', 'WLU');
    const prefix = 'https://search.example.com/';
    const tooLong = prefix + 'a'.repeat(2049 - prefix.length);

    expect(tooLong).toHaveLength(2049);
    const res = await patch('web-long-url', {
      webSearchBackend: 'searxng',
      webSearchBaseUrl: tooLong,
    }).expect(400);

    expect(res.body.message).toBe('Must be at most 2048 characters long');
    expect(await storedProject('web-long-url')).toMatchObject({ webSearchBaseUrl: null });
  }, TEST_TIMEOUT_MS);

  it('AC-7: a base URL patch on a stored tavily backend answers 400 projects.webSearchBaseUrlNeedsSearxng', async () => {
    await createProject('web-url-needs-searxng', 'WNS');
    await patchOk('web-url-needs-searxng', { webSearchBackend: 'tavily' });

    const res = await patch('web-url-needs-searxng', { webSearchBaseUrl: 'https://search.example.com' }).expect(400);

    expect(res.body.message).toBe(sentence('en', 'webSearchBaseUrlNeedsSearxng', CODE_VALIDATION));
    expect(JSON.stringify(res.body)).not.toContain('$t(');
    expect(await storedProject('web-url-needs-searxng')).toMatchObject({ webSearchBaseUrl: null });
  }, TEST_TIMEOUT_MS);

  it('AC-7: the 400 renders in Chinese for a zh-CN request', async () => {
    await createProject('web-url-needs-searxng-zh', 'WNZ');
    await patchOk('web-url-needs-searxng-zh', { webSearchBackend: 'exa' });

    const res = await patch(
      'web-url-needs-searxng-zh',
      { webSearchBaseUrl: 'https://search.example.com' },
      'root',
      'zh-CN',
    ).expect(400);

    expect(res.body.message).toBe(sentence('zh', 'webSearchBaseUrlNeedsSearxng', CODE_VALIDATION));
  }, TEST_TIMEOUT_MS);

  it('AC-8: switching the backend away from searxng stores the base URL null', async () => {
    await createProject('web-backend-switch', 'WBS');
    await patchOk('web-backend-switch', {
      webSearchBackend: 'searxng',
      webSearchBaseUrl: 'https://search.example.com',
    });

    const updated = await patchOk('web-backend-switch', { webSearchBackend: 'brave' });

    expect(updated).toMatchObject({ webSearchBackend: 'brave', webSearchBaseUrl: null });
    expect(await storedProject('web-backend-switch')).toMatchObject({ webSearchBaseUrl: null });
  }, TEST_TIMEOUT_MS);

  it('AC-9: PATCH with webSearchBackend null answers 200 with the backend null', async () => {
    await createProject('web-backend-clear', 'WBC');
    await patchOk('web-backend-clear', { webSearchBackend: 'tavily' });

    const updated = await patchOk('web-backend-clear', { webSearchBackend: null });

    expect(updated.webSearchBackend).toBeNull();
    expect(await storedProject('web-backend-clear')).toMatchObject({ webSearchBackend: null });
  }, TEST_TIMEOUT_MS);

  it('AC-10: a name-only patch leaves the stored backend and base URL unchanged', async () => {
    await createProject('web-unrelated', 'WUN');
    await patchOk('web-unrelated', {
      webSearchBackend: 'searxng',
      webSearchBaseUrl: 'https://search.example.com',
    });

    const updated = await patchOk('web-unrelated', { name: 'Renamed' });

    expect(updated.name).toBe('Renamed');
    expect(updated.webSearchBaseUrl).toBe('https://search.example.com');
    expect(updated).toMatchObject({
      webSearchBackend: 'searxng',
      webSearchBaseUrl: 'https://search.example.com',
    });
    expect(await storedProject('web-unrelated')).toMatchObject({
      webSearchBackend: 'searxng',
      webSearchBaseUrl: 'https://search.example.com',
    });
  }, TEST_TIMEOUT_MS);

  it("AC-11: PATCH with webEnabled 'yes' answers 400 common.validation.isBoolean", async () => {
    await createProject('web-boolean', 'WBT');

    const res = await patch('web-boolean', { webEnabled: 'yes' }).expect(400);

    expect(res.body.message).toBe('Must be a boolean');
    expect(await storedProject('web-boolean')).toMatchObject({ webEnabled: false });
  }, TEST_TIMEOUT_MS);

  it('AC-12: PATCH with webEnabled true by a project member without project.update answers 403', async () => {
    await createProject('web-forbidden', 'WFB');
    resetThrottle(app);
    await request(server())
      .post('/api/projects/web-forbidden/members').set(auth('root'))
      .send({ email: 'developer@koda.test', roleKey: 'developer' })
      .expect(201);

    const res = await patch('web-forbidden', { webEnabled: true }, 'member').expect(403);

    expect(res.body.ret).not.toBe(0);
    expect(await storedProject('web-forbidden')).toMatchObject({ webEnabled: false });
  }, TEST_TIMEOUT_MS);

  it('AC-13: a backend and base URL in the same patch on a non-searxng backend answers 400 with the searxng key', async () => {
    await createProject('web-conflict', 'WCF');

    const res = await patch('web-conflict', {
      webSearchBackend: 'tavily',
      webSearchBaseUrl: 'https://search.example.com',
    }).expect(400);

    expect(res.body.message).toBe(sentence('en', 'webSearchBaseUrlNeedsSearxng', CODE_VALIDATION));
    expect(await storedProject('web-conflict')).toMatchObject({
      webSearchBackend: null,
      webSearchBaseUrl: null,
    });
  }, TEST_TIMEOUT_MS);

  /**
   * Review B3: the searxng rule reads the stored backend, and reading it outside the write transaction
   * let two PATCHes both validate the pre-state — a URL-only patch and a switch to tavily that clears
   * the URL — so the URL write landed last and the project kept `tavily` with a base URL. The decision
   * now happens under the row lock inside the audited write, which this pins by pausing the URL-only
   * patch *before* it takes that lock, letting the backend switch commit first.
   */
  it('B3: a URL-only patch that loses the race to a backend switch is refused instead of writing the URL back', async () => {
    await createProject('web-race', 'WRC');
    await patchOk('web-race', { webSearchBackend: 'searxng', webSearchBaseUrl: 'https://searx.example.com' });

    const repo = app.get(PrismaProjectRepository);
    const originalLock = repo.lockBySlug;
    const gate = pause();
    let locked = 0;
    repo.lockBySlug = async (slug: string) => {
      // Only the first patch to arrive pauses, and only before it takes the lock (a pause after it
      // would hold the row the switch needs, and both would sit until Prisma's transaction timeout).
      if (locked++ === 0) {
        gate.announce();
        await gate.held;
      }
      return originalLock.call(repo, slug);
    };

    try {
      const raced = (async () => await patch('web-race', { webSearchBaseUrl: 'http://searx.lan:8080' }))();
      await gate.arrived;

      // The backend switch commits while the URL-only patch waits for its own lock.
      await patchOk('web-race', { webSearchBackend: 'tavily' });
      gate.release();

      const res = await raced;
      expect(res.status).toBe(400);
      expect(res.body.message).toBe(sentence('en', 'webSearchBaseUrlNeedsSearxng', CODE_VALIDATION));
      // The persistence invariant the migration introduced: a non-searxng backend has no base URL.
      expect(await storedProject('web-race')).toMatchObject({ webSearchBackend: 'tavily', webSearchBaseUrl: null });
    } finally {
      gate.release();
      repo.lockBySlug = originalLock;
    }
  }, TEST_TIMEOUT_MS);
});

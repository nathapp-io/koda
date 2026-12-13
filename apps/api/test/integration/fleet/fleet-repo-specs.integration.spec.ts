import { canRunDbTests } from '../../helpers/test-environment';
import request from 'supertest';
import { generateKeyPairSync } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FakeForge, startFakeForge } from '../../helpers/fake-forge';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { fixtureDb } from '../../helpers/action-context';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const ENV_KEYS = ['GITHUB_API_URL', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY_FILE', 'GITHUB_APP_SLUG'] as const;
const HEAD = 'c'.repeat(40);

// These cases exercise ConfigJobsService and GithubFleetRepoFilesReader through the real HTTP app.
describeIntegration('fleet repo specs API (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let forge: FakeForge;
  let world: FleetHttpWorld;
  let tempRoot: string;
  const saved: Record<string, string | undefined> = {};
  const auth = (who: keyof FleetHttpWorld['tokens']) => ({ Authorization: `Bearer ${world.tokens[who]}` });
  const base = () => `/api/projects/web/fleet/repos/${world.repoId}/specs`;

  beforeAll(async () => {
    forge = await startFakeForge();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    tempRoot = mkdtempSync(join(tmpdir(), 'koda-repo-specs-'));
    const keyFile = join(tempRoot, 'app.pem');
    writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    Object.assign(process.env, { GITHUB_API_URL: forge.url, GITHUB_APP_ID: '4242', GITHUB_APP_PRIVATE_KEY_FILE: keyFile, GITHUB_APP_SLUG: 'koda-fleet' });
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
  });
  beforeEach(() => {
    forge.routes.clear();
    forge.routes.set('POST /app/installations/77/access_tokens', () => ({ status: 201, body: { token: 'ghs_1', expires_at: '2099-01-01T00:00:00Z' } }));
    forge.routes.set('GET /repos/acme/app/git/ref/heads/trunk', () => ({ status: 200, body: { object: { sha: HEAD } } }));
    forge.routes.set('GET /repos/acme/app/git/ref/heads/main', () => ({ status: 200, body: { object: { sha: HEAD } } }));
    forge.routes.set(`GET /repos/acme/app/git/trees/${HEAD}%3A.nax`, () => ({
      status: 200,
      body: { truncated: false, tree: [
        { path: 'features/login/spec.md', type: 'blob', sha: 'a'.repeat(40), size: 4 },
        { path: 'specs/auth.md', type: 'blob', sha: 'b'.repeat(40), size: 4 },
        { path: 'context.md', type: 'blob', sha: 'd'.repeat(40), size: 4 },
      ] },
    }));
  });
  afterAll(async () => {
    await app.close();
    await forge.close();
    rmSync(tempRoot, { recursive: true, force: true });
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('AC-7: lists feature and root specs on an explicit ref through the fake forge', async () => {
    const listed = data<{ ref: string; files: Array<{ path: string; feature: string | null }>; truncated: boolean }>(
      await request(server).get(base()).query({ ref: 'main' }).set(auth('dev')).expect(200),
    );
    expect(listed).toEqual({ ref: 'main', files: [
      { path: '.nax/features/login/spec.md', feature: 'login' },
      { path: '.nax/specs/auth.md', feature: null },
    ], truncated: false });
  });

  it('AC-8: defaults to the repository default branch', async () => {
    const listed = data<{ ref: string }>(await request(server).get(base()).set(auth('dev')).expect(200));
    expect(listed.ref).toBe('trunk');
  });

  it('AC-9: reports a truncated forge subtree as successful', async () => {
    forge.routes.set(`GET /repos/acme/app/git/trees/${HEAD}%3A.nax`, () => ({
      status: 200, body: { truncated: true, tree: [{ path: 'specs/auth.md', type: 'blob', sha: 'b'.repeat(40), size: 4 }] },
    }));
    const listed = data<{ truncated: boolean }>(await request(server).get(base()).set(auth('dev')).expect(200));
    expect(listed.truncated).toBe(true);
  });

  it('AC-10: returns an empty list when the .nax subtree does not exist', async () => {
    forge.routes.set(`GET /repos/acme/app/git/trees/${HEAD}%3A.nax`, () => ({ status: 404, body: {} }));
    const listed = data<{ files: unknown[]; truncated: boolean }>(await request(server).get(base()).set(auth('dev')).expect(200));
    expect(listed).toMatchObject({ files: [], truncated: false });
  });

  it('AC-11: maps an unknown branch to 409', async () => {
    forge.routes.set('GET /repos/acme/app/git/ref/heads/unknown', () => ({ status: 404, body: {} }));
    await request(server).get(base()).query({ ref: 'unknown' }).set(auth('dev')).expect(409);
  });

  it('AC-12: maps a forge subtree failure to 502', async () => {
    forge.routes.set(`GET /repos/acme/app/git/trees/${HEAD}%3A.nax`, () => ({ status: 500, body: {} }));
    await request(server).get(base()).set(auth('dev')).expect(502);
  });

  it('AC-13: refuses a project member without fleet.job.dispatch', async () => {
    await request(server).get(base()).set(auth('viewer')).expect(403);
  });

  it('AC-14: refuses an invalid branch ref with 400', async () => {
    forge.requests.length = 0;
    await request(server).get(base()).query({ ref: 'a..b' }).set(auth('dev')).expect(400);
    expect(forge.requests.some((r) => r.method === 'GET' && r.path.includes('/git/trees/'))).toBe(false);
  });

  it('AC-15: refuses a repo belonging to another project with 404', async () => {
    await request(server).get(`/api/projects/web/fleet/repos/${world.foreignRepoId}/specs`).set(auth('dev')).expect(404);
  });
});

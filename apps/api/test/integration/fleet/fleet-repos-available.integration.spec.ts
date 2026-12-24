import { canRunDbTests } from '../../helpers/test-environment';
/**
 * US-002 — the available-repos route: authorization, registration marks and the GitHub identity
 * projection (PG).
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/fleet-repos-available.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, loginToken, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';
import { GitHubAppClient } from '../../../src/fleet/git-broker/github-app-client';
import { RepoCheckException } from '../../../src/fleet/git-broker/repo-check.exception';
import type { AvailableRepoListing } from '../../../src/fleet/git-broker/github-available-repos';
import { FLEET_REPO_REPOSITORY } from '../../../src/fleet/repos/domain/fleet-repo.domain';
import type { IFleetRepoRepository } from '../../../src/fleet/repos/domain/fleet-repo.domain';
import { GITHUB_COM_IDENTITY_PAGE } from '../../../src/fleet/repos/prisma-fleet-repo.repository';
import { FleetAvailableReposService } from '../../../src/fleet/repos/fleet-available-repos.service';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

/** The App slug the boot reads, so `installUrl` is asserted against a known value. */
const APP_SLUG = 'koda-fleet';

/** One installation `acme` (an Organization) holding the given repos. */
const acmeListing = (...repos: Array<{ owner: string; name: string }>): AvailableRepoListing => ({
  installations: [{
    installationId: 7n,
    account: 'acme',
    accountType: 'Organization',
    repos: repos.map(({ owner, name }) => ({ owner, name, private: false, defaultBranch: 'main' })), error: null,
  }],
  truncated: false,
});

describeIntegration('fleet available repos (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let root: string;
  let member: string;
  let listAvailableRepos: ReturnType<typeof vi.spyOn>;
  const savedSlug = process.env['GITHUB_APP_SLUG'];
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    // The service answers the install URL from the boot config, so the slug is fixed for this file.
    process.env['GITHUB_APP_SLUG'] = APP_SLUG;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    root = data<{ accessToken: string }>(
      await request(server).post('/api/auth/register').send({ email: 'root@koda.test', name: 'Root', password: TEST_PASSWORD }).expect(201),
    ).accessToken;
    await request(server).post('/api/projects').set(auth(root)).send({ name: 'Koda', slug: 'koda', key: 'KODA' }).expect(201);
    // A user with no global grant at all: the route's key is global, so being a member is not enough.
    await request(server).post('/api/admin/users').set(auth(root))
      .send({ email: 'm@koda.test', name: 'm', password: TEST_PASSWORD, role: 'MEMBER' }).expect(201);
    member = await loginToken(server, 'm@koda.test');
  });

  beforeEach(() => {
    listAvailableRepos = vi.spyOn(app.get(GitHubAppClient), 'listAvailableRepos').mockResolvedValue(acmeListing({ owner: 'acme', name: 'app' }));
    // The service holds one in-process cache entry for 60 s. Dropping it keeps each test's stubbed
    // listing the one its request reads, whatever order the tests run in.
    (app.get(FleetAvailableReposService) as unknown as { cache: unknown }).cache = null;
  });

  afterEach(() => {
    listAvailableRepos.mockRestore();
  });

  afterAll(async () => {
    await app.close();
    if (savedSlug === undefined) delete process.env['GITHUB_APP_SLUG'];
    else process.env['GITHUB_APP_SLUG'] = savedSlug;
  });

  /** The repository the route's marking reads (module-private in production; a spec reads it directly). */
  const repo = (): IFleetRepoRepository => app.get<IFleetRepoRepository>(FLEET_REPO_REPOSITORY);

  /** A repo row of the fixture world; the project it belongs to is the caller's choice. */
  const insertRepo = (over: {
    projectId: string; provider?: string; host?: string; owner?: string; name?: string;
  }) => prisma.fleetRepo.create({
    data: {
      projectId: over.projectId,
      provider: over.provider ?? 'github',
      host: over.host ?? 'https://github.com',
      owner: over.owner ?? 'acme',
      name: over.name ?? 'app',
      defaultBranch: 'main',
      githubInstallationId: BigInt(77),
      createdById: 'seed',
    },
    select: { id: true },
  });

  it('AC-1: a user without a global fleet.repo.create grant answers 403', async () => {
    await request(server).get('/api/fleet/repos/available?provider=github').set(auth(member)).expect(403);
    expect(listAvailableRepos).not.toHaveBeenCalled();
  });

  it('AC-2: a global fleet.repo.create holder asking for another provider answers 400', async () => {
    await request(server).get('/api/fleet/repos/available?provider=gitlab').set(auth(root)).expect(400);
    // The provider is required: a request that names none is refused the same way.
    await request(server).get('/api/fleet/repos/available').set(auth(root)).expect(400);
    expect(listAvailableRepos).not.toHaveBeenCalled();
  });

  it('AC-3: answers the listing with the account, installation id and install URL', async () => {
    const body = data<{
      provider: string; installUrl: string; truncated: boolean; fetchedAt: string;
      accounts: Array<{ installationId: string; account: string; accountType: string; repos: Array<{ owner: string; name: string; private: boolean; defaultBranch: string }> }>;
    }>(await request(server).get('/api/fleet/repos/available?provider=github').set(auth(root)).expect(200));

    expect(body.provider).toBe('github');
    expect(body.installUrl).toBe(`https://github.com/apps/${APP_SLUG}/installations/new`);
    expect(body.truncated).toBe(false);
    expect(Number.isNaN(Date.parse(body.fetchedAt))).toBe(false);
    expect(body.accounts).toHaveLength(1);
    expect(body.accounts[0]).toMatchObject({
      installationId: '7',
      account: 'acme',
      accountType: 'Organization',
      repos: [{ owner: 'acme', name: 'app', private: false, defaultBranch: 'main' }],
    });
  });

  it('AC-6: a GitLab row of the same owner and name leaves the listed GitHub repo unregistered', async () => {
    const project = await prisma.project.findUniqueOrThrow({ where: { slug: 'koda' } });
    await insertRepo({ projectId: project.id, provider: 'gitlab', host: 'https://gitlab.com', owner: 'acme', name: 'app' });

    const body = data<{ accounts: Array<{ repos: Array<{ owner: string; name: string; registered: unknown }> }> }>(
      await request(server).get('/api/fleet/repos/available?provider=github').set(auth(root)).expect(200),
    );

    expect(body.accounts[0].repos[0]).toMatchObject({ owner: 'acme', name: 'app', registered: null });
  });

  it('AC-11: a listing failure answers 422 with the forge reason', async () => {
    listAvailableRepos.mockRejectedValueOnce(new RepoCheckException('provider_error'));
    const failed = await request(server).get('/api/fleet/repos/available?provider=github').set(auth(root)).expect(422);
    expect(JSON.stringify(failed.body)).toContain('provider_error');

    listAvailableRepos.mockRejectedValueOnce(new RepoCheckException('github_app_not_configured'));
    const unconfigured = await request(server).get('/api/fleet/repos/available?provider=github').set(auth(root)).expect(422);
    expect(JSON.stringify(unconfigured.body)).toContain('github_app_not_configured');
  });

  it('AC-14: the identity projection reads github.com rows only, trailing slash included', async () => {
    const live = await prisma.project.create({ data: { name: 'Live', slug: 'live', key: 'LIVE' } });
    const here = await insertRepo({ projectId: live.id, host: 'https://github.com/', owner: 'acme', name: 'here' });
    await insertRepo({ projectId: live.id, host: 'https://ghe.example.com', owner: 'acme', name: 'enterprise' });

    const identities = await repo().listGithubComIdentities();

    // The Enterprise row is not an identity of github.com, so it is absent; the row stored with a
    // trailing slash is.
    expect(identities.filter((identity) => identity.project.slug === 'live')).toEqual([{
      id: here.id,
      owner: 'acme',
      name: 'here',
      project: { slug: 'live', name: 'Live', deleted: false },
    }]);
  });

  it('AC-15: a row whose project is soft-deleted still holds its identity, marked as deleted', async () => {
    // A soft-deleted project keeps its rows, so the identity is taken although nothing dispatches into
    // it: the listing has to say so rather than offer the repo as free.
    const old = await prisma.project.create({ data: { name: 'Old', slug: 'old', key: 'OLD', deletedAt: new Date() } });
    const legacy = await insertRepo({ projectId: old.id, owner: 'acme', name: 'legacy' });
    listAvailableRepos.mockResolvedValue(acmeListing({ owner: 'acme', name: 'legacy' }));

    const identities = await repo().listGithubComIdentities();
    expect(identities.find((identity) => identity.id === legacy.id)).toEqual({
      id: legacy.id,
      owner: 'acme',
      name: 'legacy',
      project: { slug: 'old', name: 'Old', deleted: true },
    });

    const body = data<{ accounts: Array<{ repos: Array<{ name: string; registered: unknown }> }> }>(
      await request(server).get('/api/fleet/repos/available?provider=github').set(auth(root)).expect(200),
    );
    expect(body.accounts[0].repos[0]).toMatchObject({
      name: 'legacy',
      registered: { repoId: legacy.id, projectSlug: 'old', projectName: 'Old', projectDeleted: true },
    });
  });

  it('F1: the identity projection is complete past one page of rows', async () => {
    // A row past the projection's page must still be marked, or the route offers an already-registered
    // repo as free and registering it answers 409. The rows carry distinct registration times, so the
    // answer's order is asserted too: oldest first.
    const bulk = await prisma.project.create({ data: { name: 'Bulk', slug: 'bulk', key: 'BULK' } });
    const total = GITHUB_COM_IDENTITY_PAGE + 1;
    const base = Date.UTC(2026, 0, 1);
    await prisma.fleetRepo.createMany({
      data: Array.from({ length: total }, (_, index) => ({
        projectId: bulk.id,
        provider: 'github',
        owner: 'acme',
        name: `bulk-${String(index + 1).padStart(4, '0')}`,
        defaultBranch: 'main',
        createdById: 'seed',
        createdAt: new Date(base + index * 1000),
      })),
    });

    const identities = (await repo().listGithubComIdentities())
      .filter((identity) => identity.project.slug === 'bulk');

    expect(identities).toHaveLength(total);
    expect(identities[0].name).toBe('bulk-0001');
    expect(identities[total - 1].name).toBe(`bulk-${total}`);
  });
});

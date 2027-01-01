import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { PrismaTransactionManager, type PrismaService } from '@nathapp/nestjs-prisma';
import { testFleetConfig } from '../../../../src/common/test-helpers/fleet-config';
import { FleetHttpClient } from '../../../../src/fleet/git-broker/fleet-http-client';
import { GitHubAppClient } from '../../../../src/fleet/git-broker/github-app-client';
import { GithubReleasesClient } from '../../../../src/fleet/release-watch/github-releases.client';
import { EnvironmentVersionClient } from '../../../../src/fleet/release-watch/environment-version.client';
import { PrismaReleaseWatchRepository } from '../../../../src/fleet/release-watch/prisma-release-watch.repository';
import { ReleaseWatchPoller } from '../../../../src/fleet/release-watch/release-watch.poller';
import { OutboundUrlGuard } from '../../../../src/webhook/outbound/outbound-url-guard';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { startFakeForge, type FakeForge } from '../../../helpers/fake-forge';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';
import { createTestPrismaClient } from '../../../helpers/test-prisma';

const describeDb = canRunDbTests() ? describe : describe.skip;
const NOW = new Date('2027-03-05T12:00:00Z');
const TAGGED = new Date('2027-02-01T12:00:00Z');
const OLDEST = new Date('2027-02-02T12:00:00Z');
const ENABLED = new Date('2027-02-03T12:00:00Z');
const TOKEN = 'sentinel-release-watch-token';

/** Real PostgreSQL transactions and real forge clients; only the remote GitHub is fake. */
describeDb('ReleaseWatchPoller (PG)', () => {
  const prisma = createTestPrismaClient();
  const tx = new PrismaTransactionManager(prisma);
  // Resolve the active client per operation, just like PrismaModule's transparent proxy.
  const service = { get client() { return tx.getClient<PrismaClient>(); } } as PrismaService<PrismaClient>;
  const repository = new PrismaReleaseWatchRepository(service);
  let forge: FakeForge;
  let releases: GithubReleasesClient;
  let poller: ReleaseWatchPoller;
  let keyDir: string;
  let seq = 0;

  const watchedRepo = async (over: Record<string, unknown> = {}) => {
    const project = await prisma.project.create({
      data: { name: 'release-watch', slug: `release-watch-${++seq}`, key: `RW${seq}` },
    });
    return prisma.fleetRepo.create({ data: {
      projectId: project.id, provider: 'github', owner: 'acme', name: `web-${seq}`, defaultBranch: 'main',
      githubInstallationId: 7n, createdById: 'u1', releaseWatch: true, releaseWatchEnabledAt: ENABLED, ...over,
    } });
  };

  const publish = (repo: { owner: string; name: string; defaultBranch: string }, tags = ['v0.7.0'], count = 14) => {
    const base = `/repos/${repo.owner}/${repo.name}`;
    forge.routes.set(`GET ${base}/tags`, () => ({ status: 200, body: tags.map((name) => ({ name })) }));
    forge.routes.set(`GET ${base}/compare/v0.7.0...${encodeURIComponent(repo.defaultBranch)}`, () => ({
      status: 200, body: {
        total_commits: count,
        base_commit: { commit: { committer: { date: TAGGED.toISOString() } } },
        commits: count ? [{ commit: { committer: { date: OLDEST.toISOString() } } }] : [],
      },
    }));
  };
  const stored = (repoId: string) => prisma.fleetRepoRelease.findUnique({ where: { repoId } });

  beforeAll(async () => {
    await resetDb();
    forge = await startFakeForge();
    keyDir = mkdtempSync(join(tmpdir(), 'koda-release-watch-'));
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyFile = join(keyDir, 'app.pem');
    writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));
    const config = testFleetConfig({ githubAppId: '4242', githubAppPrivateKeyFile: keyFile, githubAppSlug: 'koda-fleet', httpTimeoutMs: 5000 });
    const http = new FleetHttpClient(config);
    const github = new GitHubAppClient(config, { githubApiUrl: forge.url }, http, {} as never);
    releases = new GithubReleasesClient(http, { githubApiUrl: forge.url });
    // These cases have no environments; the allow-list is empty, so no address could ever be read.
    const versions = new EnvironmentVersionClient(
      new OutboundUrlGuard({ allowedHostnames: [], allowedCidrs: [], deliveryTimeoutMs: 2000 }, { resolve: async () => [] } as never),
    );
    poller = new ReleaseWatchPoller(repository, github, releases, versions, tx, {
      sweepEnabled: false, releasePollSec: 900,
    });
  }, 60_000);

  beforeEach(async () => {
    forge.routes.clear();
    forge.requests.length = 0;
    forge.routes.set('POST /app/installations/7/access_tokens', () => ({
      status: 201, body: { token: TOKEN, expires_at: '2027-03-05T13:00:00Z' },
    }));
    await prisma.fleetRepo.deleteMany();
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    poller?.onModuleDestroy();
    await forge?.close();
    await prisma.$disconnect();
    if (keyDir) rmSync(keyDir, { recursive: true, force: true });
  });

  it('AC-1: stores v0.7.0, its date, 14 commits and the oldest date', async () => {
    const repo = await watchedRepo();
    publish(repo);
    const lock = repository.lockWatchedRepo.bind(repository);
    vi.spyOn(repository, 'lockWatchedRepo').mockImplementation(async (id) => {
      expect(tx.isInTransaction()).toBe(true);
      return lock(id);
    });
    await poller.poll(NOW);
    expect(await stored(repo.id)).toEqual({
      repoId: repo.id, tag: 'v0.7.0', taggedAt: TAGGED, unreleasedCommits: 14,
      oldestUnreleasedAt: OLDEST, checkedAt: NOW,
    });
    expect(forge.requests.find((r) => r.method === 'POST')?.body).toEqual({
      repositories: [repo.name], permissions: { contents: 'read', metadata: 'read' },
    });
  });

  it('AC-2: compares the latest stable tag with the repository defaultBranch', async () => {
    const repo = await watchedRepo({ defaultBranch: 'release/next' });
    publish(repo, ['v0.6.9', 'v9.0.0-rc.1', 'v0.7.0']);
    await poller.poll(NOW);
    expect(forge.requests.filter((r) => r.path.includes('/compare/')).map((r) => r.path))
      .toEqual([`/repos/acme/${repo.name}/compare/v0.7.0...release%2Fnext`]);
    expect((await stored(repo.id))?.tag).toBe('v0.7.0');
  });

  it('AC-3: stores null tag and zero commits for prereleases without comparing', async () => {
    const repo = await watchedRepo();
    publish(repo, ['v0.7.0-rc.1', 'v1.0.0-beta']);
    await poller.poll(NOW);
    expect(await stored(repo.id)).toEqual({
      repoId: repo.id, tag: null, taggedAt: null, unreleasedCommits: 0, oldestUnreleasedAt: null, checkedAt: NOW,
    });
    expect(forge.requests.filter((r) => r.path.includes('/compare/'))).toEqual([]);
  });

  it('AC-4: replaces stored facts at the next pass', async () => {
    const repo = await watchedRepo();
    publish(repo);
    await poller.poll(NOW);
    expect((await stored(repo.id))?.unreleasedCommits).toBe(14);
    publish(repo, ['v0.8.0']);
    forge.routes.set(`GET /repos/acme/${repo.name}/compare/v0.8.0...main`, () => ({
      status: 200, body: {
        total_commits: 0,
        base_commit: { commit: { committer: { date: NOW.toISOString() } } },
        commits: [],
      },
    }));
    const later = new Date(NOW.getTime() + 900_000);
    await poller.poll(later);
    expect(await stored(repo.id)).toEqual({
      repoId: repo.id, tag: 'v0.8.0', taggedAt: NOW, unreleasedCommits: 0,
      oldestUnreleasedAt: null, checkedAt: later,
    });
  });

  it('AC-5: makes no requests for a disabled repo or a deleted project', async () => {
    const disabled = await watchedRepo({ releaseWatch: false });
    const deleted = await watchedRepo();
    await prisma.project.update({ where: { id: deleted.projectId }, data: { deletedAt: NOW } });
    await watchedRepo({ githubInstallationId: null });
    await watchedRepo({ provider: 'gitlab' });
    const active = await watchedRepo();
    publish(active);
    await poller.poll(NOW);
    // A positive control rules out a poller that did nothing; only the eligible repository is read.
    const mints = forge.requests.filter((r) => r.method === 'POST');
    expect(mints.map((r) => r.body)).toEqual([{
      repositories: [active.name], permissions: { contents: 'read', metadata: 'read' },
    }]);
    expect(forge.requests.filter((r) => r.method === 'GET').every((r) => r.path.startsWith(`/repos/acme/${active.name}/`))).toBe(true);
    expect(await stored(disabled.id)).toBeNull();
    expect(await stored(deleted.id)).toBeNull();
    expect((await stored(active.id))?.checkedAt).toEqual(NOW);
    expect(await prisma.fleetRepoRelease.count()).toBe(1);
  });

  it('AC-6: keeps rejected repository facts and stores the next repository', async () => {
    const first = await watchedRepo({ id: 'release-a', name: 'alpha' });
    const second = await watchedRepo({ id: 'release-b', name: 'beta' });
    const original = await prisma.fleetRepoRelease.create({ data: {
      repoId: first.id, tag: 'v0.6.0', taggedAt: TAGGED, unreleasedCommits: 3,
      oldestUnreleasedAt: OLDEST, checkedAt: ENABLED,
    } });
    publish(first);
    // Fail after tags succeeded, so partially read facts cannot overwrite the previous snapshot.
    forge.routes.set('GET /repos/acme/alpha/compare/v0.7.0...main', () => ({ status: 403 }));
    publish(second);
    await poller.poll(NOW);
    expect(await stored(first.id)).toEqual(original);
    expect((await stored(second.id))?.checkedAt).toEqual(NOW);
  });

  it('AC-7: logs a warning on GitHub rejection without the minted token', async () => {
    const repo = await watchedRepo();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();
    // Even a foreign error message containing the token must not be logged.
    vi.spyOn(releases, 'listTagNames').mockRejectedValueOnce(new Error(`failed Bearer ${TOKEN}`));
    await poller.poll(NOW);
    expect(forge.requests.some((r) => r.method === 'POST')).toBe(true);
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).toContain(repo.name);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
    expect(await stored(repo.id)).toBeNull();
  });

  it('AC-8: writes no release when the switch turns off during GitHub read', async () => {
    const repo = await watchedRepo();
    publish(repo);
    const compare = releases.compareWithTag.bind(releases);
    vi.spyOn(releases, 'compareWithTag').mockImplementationOnce(async (...args) => {
      const result = await compare(...args);
      await prisma.fleetRepo.update({ where: { id: repo.id }, data: { releaseWatch: false, releaseWatchEnabledAt: null } });
      return result;
    });
    await poller.poll(NOW);
    expect(forge.requests.some((r) => r.path.includes('/compare/'))).toBe(true);
    expect(await stored(repo.id)).toBeNull();
  });

  it('AC-9: writes no release when the switch turns off and on during GitHub read', async () => {
    const repo = await watchedRepo();
    publish(repo);
    const compare = releases.compareWithTag.bind(releases);
    vi.spyOn(releases, 'compareWithTag').mockImplementationOnce(async (...args) => {
      const result = await compare(...args);
      await prisma.fleetRepo.update({ where: { id: repo.id }, data: { releaseWatch: false, releaseWatchEnabledAt: null } });
      await prisma.fleetRepo.update({ where: { id: repo.id }, data: { releaseWatch: true, releaseWatchEnabledAt: NOW } });
      return result;
    });
    await poller.poll(NOW);
    expect(forge.requests.some((r) => r.path.includes('/compare/'))).toBe(true);
    expect(await stored(repo.id)).toBeNull();
  });
});

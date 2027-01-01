/**
 * US-007 — the pass reads the environments of every watched repository and stores what their
 * addresses answer.
 *
 * Real PostgreSQL, the real `EnvironmentVersionClient` and one loopback HTTP server that answers
 * like a deployment does; only GitHub is a fake forge. Every case carries a positive control (the
 * request reached the address, or a neighbouring row changed), so a pass that did nothing cannot
 * make a test pass.
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { PrismaTransactionManager, type PrismaService } from '@nathapp/nestjs-prisma';
import { testFleetConfig } from '../../../../src/common/test-helpers/fleet-config';
import { PrismaFleetEnvironmentRepository } from '../../../../src/fleet/environments/prisma-fleet-environment.repository';
import { FleetEnvironmentsService } from '../../../../src/fleet/environments/fleet-environments.service';
import { FleetHttpClient } from '../../../../src/fleet/git-broker/fleet-http-client';
import { GitHubAppClient } from '../../../../src/fleet/git-broker/github-app-client';
import { EnvironmentVersionClient } from '../../../../src/fleet/release-watch/environment-version.client';
import { GithubReleasesClient } from '../../../../src/fleet/release-watch/github-releases.client';
import { PrismaReleaseWatchRepository } from '../../../../src/fleet/release-watch/prisma-release-watch.repository';
import { latestStableTag } from '../../../../src/fleet/release-watch/release-version';
import { ReleaseWatchPoller } from '../../../../src/fleet/release-watch/release-watch.poller';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { OutboundUrlGuard } from '../../../../src/webhook/outbound/outbound-url-guard';
import { startFakeForge, type FakeForge } from '../../../helpers/fake-forge';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';
import { createTestPrismaClient } from '../../../helpers/test-prisma';

const describeDb = canRunDbTests() ? describe : describe.skip;
const NOW = new Date('2027-03-05T12:00:00Z');
const TAGGED = new Date('2027-02-01T12:00:00Z');
const OLDER = new Date('2027-01-15T12:00:00Z');
const LATER = new Date('2027-03-01T12:00:00Z');
const ENABLED = new Date('2027-01-20T12:00:00Z');
const LOOPBACK = '127.0.0.1';
/** The environment address, allow-listed so the guard lets the client call it; DNS is stubbed. */
const ENV_HOST = 'env.test';

interface Answer {
  status: number;
  body: string;
}

/** The deployment side of the watch: one loopback server answering a version per path. */
interface EnvServer {
  url(path: string): string;
  answer(path: string, status: number, body?: string): void;
  /** Holds the answers of a path until `release(path)`, so the test can act mid-read. */
  hold(path: string): void;
  release(path: string): void;
  /** Releases every held path, so a failed case cannot leave a request hanging. */
  releaseAll(): void;
  /** Every path a request reached, in order. */
  readonly requests: string[];
  close(): Promise<void>;
}

async function startEnvServer(): Promise<EnvServer> {
  const answers = new Map<string, Answer>();
  const held = new Map<string, { promise: Promise<void>; release: () => void }>();
  const requests: string[] = [];
  let port = 0;

  const server = http.createServer((req, res) => {
    const path = req.url ?? '/';
    req.resume();
    req.on('end', () => {
      requests.push(path);
      const send = (): void => {
        const answer = answers.get(path) ?? { status: 404, body: '' };
        res.writeHead(answer.status, { 'content-type': 'application/json' });
        res.end(answer.body);
      };
      const wait = held.get(path);
      if (wait === undefined) send();
      else void wait.promise.then(send);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOOPBACK, () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the test server did not bind a port');
  port = address.port;

  return {
    url: (path) => `http://${ENV_HOST}:${port}${path}`,
    answer: (path, status, body = '') => { answers.set(path, { status, body }); },
    hold: (path) => {
      let open!: () => void;
      const promise = new Promise<void>((resolve) => { open = resolve; });
      held.set(path, { promise, release: open });
    },
    release: (path) => {
      held.get(path)?.release();
      held.delete(path);
    },
    releaseAll: () => {
      for (const entry of held.values()) entry.release();
      held.clear();
    },
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** Every Logger line the code under test emitted, so a case can assert on what was not logged. */
function captureLogs(): () => string {
  const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  const debug = vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  return () => [log, warn, error, debug]
    .flatMap((spy) => spy.mock.calls as unknown[][])
    .map((call) => call.join(' '))
    .join('\n');
}

/** Real PostgreSQL transactions and real clients; only the remote GitHub and the address are local. */
describeDb('US-007: the release watch reads the environments of a repository (PG)', () => {
  const prisma = createTestPrismaClient();
  const tx = new PrismaTransactionManager(prisma);
  const service = { get client() { return tx.getClient<PrismaClient>(); } } as PrismaService<PrismaClient>;
  const repository = new PrismaReleaseWatchRepository(service);
  let forge: FakeForge;
  let server: EnvServer;
  let releases: GithubReleasesClient;
  let poller: ReleaseWatchPoller;
  let environments: FleetEnvironmentsService;
  let keyDir: string;
  let seq = 0;

  const watchedRepo = async (over: Record<string, unknown> = {}) => {
    const project = await prisma.project.create({
      data: { name: 'release-watch', slug: `release-watch-${++seq}`, key: `RW${seq}` },
    });
    return prisma.fleetRepo.create({
      data: {
        projectId: project.id, provider: 'github', owner: 'acme', name: `web-${seq}`, defaultBranch: 'main',
        githubInstallationId: 7n, createdById: 'u1', releaseWatch: true, releaseWatchEnabledAt: ENABLED, ...over,
      },
    });
  };

  /** Publishes the tags of a repository and the compare against its default branch. */
  const publish = (
    repo: { owner: string; name: string; defaultBranch: string },
    tags: string[],
    tagDate: Date = TAGGED,
  ) => {
    const base = `/repos/${repo.owner}/${repo.name}`;
    forge.routes.set(`GET ${base}/tags`, () => ({ status: 200, body: tags.map((name) => ({ name })) }));
    const latest = latestStableTag(tags);
    if (latest === null) return;
    forge.routes.set(`GET ${base}/compare/${latest}...${encodeURIComponent(repo.defaultBranch)}`, () => ({
      status: 200,
      body: {
        total_commits: 2,
        base_commit: { commit: { committer: { date: tagDate.toISOString() } } },
        commits: [{ commit: { committer: { date: tagDate.toISOString() } } }],
      },
    }));
  };

  const environment = async (
    repoId: string,
    input: {
      name: string;
      url?: string;
      versionField?: string;
      version?: string | null;
      readAt?: Date | null;
      behindSince?: Date | null;
    },
  ) => prisma.fleetEnvironment.create({
    data: {
      repoId,
      name: input.name,
      url: input.url ?? server.url(`/${input.name}`),
      versionField: input.versionField ?? 'version',
      watchedFrom: ENABLED,
      version: input.version ?? null,
      readAt: input.readAt ?? null,
      behindSince: input.behindSince ?? null,
    },
  });

  const envRow = (id: string) => prisma.fleetEnvironment.findUniqueOrThrow({ where: { id } });
  const releaseRow = (repoId: string) => prisma.fleetRepoRelease.findUnique({ where: { repoId } });

  beforeAll(async () => {
    await resetDb();
    forge = await startFakeForge();
    server = await startEnvServer();
    keyDir = mkdtempSync(join(tmpdir(), 'koda-environment-watch-'));
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyFile = join(keyDir, 'app.pem');
    writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));
    const config = testFleetConfig({
      githubAppId: '4242', githubAppPrivateKeyFile: keyFile, githubAppSlug: 'koda-fleet', httpTimeoutMs: 5000,
    });
    const httpClient = new FleetHttpClient(config);
    const github = new GitHubAppClient(config, { githubApiUrl: forge.url }, httpClient, {} as never);
    releases = new GithubReleasesClient(httpClient, { githubApiUrl: forge.url });
    const guard = new OutboundUrlGuard(
      { allowedHostnames: [ENV_HOST], allowedCidrs: [], deliveryTimeoutMs: 2000 },
      { resolve: async () => [LOOPBACK] } as never,
    );
    poller = new ReleaseWatchPoller(
      repository, github, releases, new EnvironmentVersionClient(guard), tx,
      { sweepEnabled: false, releasePollSec: 900 },
    );
    // The real PATCH path of `PATCH /fleet/environments/:id` (its audit entry is the only stub), so a
    // case can run it while the pass is reading an address.
    environments = new FleetEnvironmentsService(
      new PrismaFleetEnvironmentRepository(service), tx,
      { record: async () => undefined } as never, guard,
    );
  }, 60_000);

  beforeEach(async () => {
    // Every repository of an earlier case would be read by this pass too: each case starts empty.
    await prisma.fleetRepo.deleteMany();
    forge.routes.clear();
    forge.requests.length = 0;
    server.requests.length = 0;
    server.releaseAll();
    forge.routes.set('POST /app/installations/7/access_tokens', () => ({
      status: 201, body: { token: 'sentinel-environment-watch-token', expires_at: '2027-03-05T13:00:00Z' },
    }));
  });

  afterEach(() => {
    server.releaseAll();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    poller?.onModuleDestroy();
    await server?.close();
    await forge?.close();
    await prisma.$disconnect();
    if (keyDir) rmSync(keyDir, { recursive: true, force: true });
  });

  it('AC-1: stores the version and readAt of an environment that answers 0.7.0', async () => {
    const repo = await watchedRepo();
    publish(repo, ['v0.7.0']);
    const env = await environment(repo.id, { name: 'prod' });
    server.answer('/prod', 200, JSON.stringify({ version: '0.7.0' }));

    await poller.poll(NOW);

    expect(server.requests).toEqual(['/prod']);
    expect(await envRow(env.id)).toMatchObject({ version: '0.7.0', readAt: NOW, behindSince: null });
  });

  it('AC-2: a version behind the release stores the date of the tag as behindSince', async () => {
    const repo = await watchedRepo();
    publish(repo, ['v0.7.0']);
    const env = await environment(repo.id, { name: 'prod' });
    server.answer('/prod', 200, JSON.stringify({ version: '0.6.0' }));

    await poller.poll(NOW);

    expect((await releaseRow(repo.id))?.tag).toBe('v0.7.0');
    expect(await envRow(env.id)).toMatchObject({ version: '0.6.0', readAt: NOW, behindSince: TAGGED });
  });

  it('AC-3: a version still behind after a newer tag keeps its behindSince', async () => {
    const repo = await watchedRepo();
    publish(repo, ['v0.7.0'], TAGGED);
    const env = await environment(repo.id, { name: 'prod' });
    server.answer('/prod', 200, JSON.stringify({ version: '0.6.0' }));

    await poller.poll(NOW);
    expect((await envRow(env.id)).behindSince).toEqual(TAGGED);

    publish(repo, ['v0.8.0'], LATER);
    const next = new Date(NOW.getTime() + 900_000);
    await poller.poll(next);

    expect((await releaseRow(repo.id))?.tag).toBe('v0.8.0');
    expect(await envRow(env.id)).toMatchObject({ version: '0.6.0', readAt: next, behindSince: TAGGED });
  });

  it('AC-4: a version that has caught up clears behindSince', async () => {
    const repo = await watchedRepo();
    publish(repo, ['v0.7.0']);
    const env = await environment(repo.id, {
      name: 'prod', version: '0.6.0', readAt: OLDER, behindSince: TAGGED,
    });
    server.answer('/prod', 200, JSON.stringify({ version: '0.7.0' }));

    await poller.poll(NOW);

    expect(await envRow(env.id)).toMatchObject({ version: '0.7.0', readAt: NOW, behindSince: null });
  });

  it('AC-5: a read that answers an error leaves version, readAt and behindSince as they are', async () => {
    const repo = await watchedRepo();
    publish(repo, ['v0.7.0']);
    const env = await environment(repo.id, {
      name: 'prod', version: '0.6.0', readAt: OLDER, behindSince: TAGGED,
    });
    server.answer('/prod', 503, JSON.stringify({ version: '0.7.0' }));

    await poller.poll(NOW);

    // The read happened (positive control) and the answer changed nothing at all.
    expect(server.requests).toEqual(['/prod']);
    expect(await envRow(env.id)).toEqual(env);
  });

  it('AC-6: when GitHub rejects, the environments are read and compared with the stored tag', async () => {
    const repo = await watchedRepo();
    await prisma.fleetRepoRelease.create({
      data: {
        repoId: repo.id, tag: 'v0.7.0', taggedAt: TAGGED, unreleasedCommits: 4,
        oldestUnreleasedAt: OLDER, checkedAt: OLDER,
      },
    });
    forge.routes.set(`GET /repos/acme/${repo.name}/tags`, () => ({ status: 403 }));
    const env = await environment(repo.id, { name: 'prod' });
    server.answer('/prod', 200, JSON.stringify({ version: '0.6.0' }));

    await poller.poll(NOW);

    expect(forge.requests.some((request) => request.path.endsWith('/tags'))).toBe(true);
    expect(await envRow(env.id)).toMatchObject({ version: '0.6.0', readAt: NOW, behindSince: TAGGED });
    expect((await releaseRow(repo.id))?.checkedAt).toEqual(OLDER);
  });

  it('AC-7: without a stored release the version and readAt are stored and behindSince stays null', async () => {
    const repo = await watchedRepo();
    forge.routes.set(`GET /repos/acme/${repo.name}/tags`, () => ({ status: 403 }));
    const env = await environment(repo.id, { name: 'prod' });
    server.answer('/prod', 200, JSON.stringify({ version: '0.6.0' }));

    await poller.poll(NOW);

    expect(await releaseRow(repo.id)).toBeNull();
    expect(await envRow(env.id)).toMatchObject({ version: '0.6.0', readAt: NOW, behindSince: null });
  });

  it('a PATCH of the address while it is read leaves the environment as the PATCH wrote it', async () => {
    const repo = await watchedRepo();
    publish(repo, ['v0.7.0']);
    const env = await environment(repo.id, {
      name: 'prod', version: '0.5.0', readAt: OLDER, behindSince: TAGGED,
    });
    server.answer('/prod', 200, JSON.stringify({ version: '0.6.0' }));
    server.answer('/moved', 200, JSON.stringify({ version: '0.7.0' }));
    server.hold('/prod');

    const polling = poller.poll(NOW);
    await vi.waitFor(() => expect(server.requests).toContain('/prod'), { timeout: 10_000 });
    // The real write of `PATCH /fleet/environments/:id`: it locks the row and reads it again, so the
    // pass cannot store a version read from the address this request replaced.
    const patched = await environments.update(env.id, { url: server.url('/moved') }, NOW);
    server.release('/prod');
    await polling;

    expect(patched).toMatchObject({ url: server.url('/moved'), name: 'prod', version: null, readAt: null });
    expect(await envRow(env.id)).toMatchObject({
      url: server.url('/moved'), version: null, readAt: null, behindSince: null, watchedFrom: NOW,
    });
    expect(server.requests).toEqual(['/prod']);
  });

  it('AC-8: an address changed while it is read stores no version', async () => {
    const repo = await watchedRepo();
    publish(repo, ['v0.7.0']);
    const env = await environment(repo.id, {
      name: 'prod', version: '0.5.0', readAt: OLDER, behindSince: TAGGED,
    });
    server.answer('/prod', 200, JSON.stringify({ version: '0.6.0' }));
    server.answer('/moved', 200, JSON.stringify({ version: '0.6.0' }));
    server.hold('/prod');

    const polling = poller.poll(NOW);
    await vi.waitFor(() => expect(server.requests).toContain('/prod'), { timeout: 10_000 });
    // What `PATCH /fleet/environments/:id` writes for a new address, while the old one is read.
    await prisma.fleetEnvironment.update({
      where: { id: env.id },
      data: { url: server.url('/moved'), watchedFrom: NOW, version: null, readAt: null, behindSince: null },
    });
    server.release('/prod');
    await polling;

    expect(await envRow(env.id)).toMatchObject({
      url: server.url('/moved'), version: null, readAt: null, behindSince: null,
    });
    expect(server.requests).toEqual(['/prod']);
  });

  it('AC-9: an environment of a repository with the switch off is not read', async () => {
    const off = await watchedRepo({ releaseWatch: false });
    const on = await watchedRepo();
    publish(on, ['v0.7.0']);
    const quiet = await environment(off.id, { name: 'quiet' });
    server.answer('/quiet', 200, JSON.stringify({ version: '0.6.0' }));
    const live = await environment(on.id, { name: 'live' });
    server.answer('/live', 200, JSON.stringify({ version: '0.7.0' }));

    await poller.poll(NOW);

    expect(server.requests).toEqual(['/live']);
    expect(await envRow(live.id)).toMatchObject({ version: '0.7.0', readAt: NOW });
    expect(await envRow(quiet.id)).toEqual(quiet);
  });

  it('calls no address when the switch is turned off while GitHub is read', async () => {
    const repo = await watchedRepo();
    publish(repo, ['v0.7.0']);
    const env = await environment(repo.id, { name: 'prod' });
    server.answer('/prod', 200, JSON.stringify({ version: '0.6.0' }));
    const compare = releases.compareWithTag.bind(releases);
    vi.spyOn(releases, 'compareWithTag').mockImplementationOnce(async (...args) => {
      const result = await compare(...args);
      // The switch goes off between the forge read and the transaction that would store it.
      await prisma.fleetRepo.update({
        where: { id: repo.id }, data: { releaseWatch: false, releaseWatchEnabledAt: null },
      });
      return result;
    });

    await poller.poll(NOW);

    // The forge read happened, and the environment's address was never called.
    expect(forge.requests.some((request) => request.path.includes('/compare/'))).toBe(true);
    expect(server.requests).toEqual([]);
    expect(await releaseRow(repo.id)).toBeNull();
    expect(await envRow(env.id)).toMatchObject({ version: null, readAt: null, behindSince: null });
  });

  it('calls no further address when the switch is turned off while an address is read', async () => {
    const repo = await watchedRepo();
    publish(repo, ['v0.7.0']);
    const alpha = await environment(repo.id, { name: 'alpha' });
    const beta = await environment(repo.id, { name: 'beta' });
    server.answer('/alpha', 200, JSON.stringify({ version: '0.6.0' }));
    server.answer('/beta', 200, JSON.stringify({ version: '0.6.0' }));
    server.hold('/alpha');

    const polling = poller.poll(NOW);
    await vi.waitFor(() => expect(server.requests).toContain('/alpha'), { timeout: 10_000 });
    await prisma.fleetRepo.update({
      where: { id: repo.id }, data: { releaseWatch: false, releaseWatchEnabledAt: null },
    });
    server.release('/alpha');
    await polling;

    // The first address was read once, and the second one was never called.
    expect(server.requests).toEqual(['/alpha']);
    expect(await envRow(alpha.id)).toMatchObject({ version: null, readAt: null, behindSince: null });
    expect(await envRow(beta.id)).toMatchObject({ version: null, readAt: null, behindSince: null });
  });

  it('AC-11: a switch turned off and on while an address is read writes no version and no behindSince', async () => {
    const repo = await watchedRepo();
    publish(repo, ['v0.7.0']);
    const env = await environment(repo.id, { name: 'prod' });
    server.answer('/prod', 200, JSON.stringify({ version: '0.6.0' }));
    server.hold('/prod');

    const polling = poller.poll(NOW);
    await vi.waitFor(() => expect(server.requests).toContain('/prod'), { timeout: 10_000 });
    await prisma.fleetRepo.update({
      where: { id: repo.id }, data: { releaseWatch: false, releaseWatchEnabledAt: null },
    });
    await prisma.fleetRepo.update({
      where: { id: repo.id }, data: { releaseWatch: true, releaseWatchEnabledAt: NOW },
    });
    server.release('/prod');
    await polling;

    expect(await envRow(env.id)).toMatchObject({ version: null, readAt: null, behindSince: null });
  });

  it('AC-12: when the stored release has a null tag a read version makes behindSince null', async () => {
    const repo = await watchedRepo();
    await prisma.fleetRepoRelease.create({
      data: {
        repoId: repo.id, tag: null, taggedAt: null, unreleasedCommits: 0,
        oldestUnreleasedAt: null, checkedAt: OLDER,
      },
    });
    forge.routes.set(`GET /repos/acme/${repo.name}/tags`, () => ({ status: 403 }));
    const env = await environment(repo.id, {
      name: 'prod', version: '0.6.0', readAt: OLDER, behindSince: TAGGED,
    });
    server.answer('/prod', 200, JSON.stringify({ version: '0.6.0' }));

    await poller.poll(NOW);

    expect((await releaseRow(repo.id))?.tag).toBeNull();
    expect(await envRow(env.id)).toMatchObject({ version: '0.6.0', readAt: NOW, behindSince: null });
  });

  it('AC-13: a failed store logs the environment id without the address and reads the next one', async () => {
    const repo = await watchedRepo();
    publish(repo, ['v0.7.0']);
    const alpha = await environment(repo.id, { name: 'alpha' });
    const beta = await environment(repo.id, { name: 'beta' });
    server.answer('/alpha', 200, JSON.stringify({ version: '0.6.0' }));
    server.answer('/beta', 200, JSON.stringify({ version: '0.6.0' }));
    vi.spyOn(repository, 'storeEnvironmentVersion').mockImplementationOnce(async () => {
      throw new Error(`could not store the version of ${server.url('/alpha')}`);
    });
    const logged = captureLogs();

    await poller.poll(NOW);

    expect(server.requests).toEqual(['/alpha', '/beta']);
    expect(await envRow(alpha.id)).toMatchObject({ version: null, readAt: null, behindSince: null });
    expect(await envRow(beta.id)).toMatchObject({ version: '0.6.0', readAt: NOW, behindSince: TAGGED });
    const text = logged();
    // The environment's id and the error's name, never the message the store failed with.
    expect(text).toContain(`${alpha.id}: Error`);
    expect(text).not.toContain(ENV_HOST);
    expect(text).not.toContain('/alpha');
  });
});

import { canRunDbTests } from '../helpers/test-environment';
/**
 * Masked values handed to runners through POST /fleet/runner/sync (PG, with an in-process secret store).
 * Run: cd apps/api && bun run test:scoped test/integration/masked-value-sync.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../src/generated/prisma/client';
import type { SyncRequest, SyncResponse } from '../../src/fleet/common/protocol';
import { scopeKeyFor } from '../../src/fleet/provider-credentials/provider-credential.domain';
import { SECRET_STORE_REGISTRY, type SecretStoreRegistry } from '../../src/fleet/secrets/store/secret-store-registry';
import { expectGuardActive, fixtureDb } from '../helpers/action-context';
import { enrollRunner, FleetHttpWorld, seedFleetHttpWorld, syncBody } from '../helpers/fleet-fixtures';
import { data } from '../helpers/http-app';
import { resetDb } from '../helpers/reset-db';
import { bootSecretStoreApp, type SecretStoreApp } from '../helpers/secret-store-fixture';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const ENV_WAIT = 'FLEET_SYNC_WAIT_MS';
/** In every stored value, so one scan of the tables finds any copy of any of them. */
const SENTINEL = 'sentinel-4b81de';

interface Runner { runnerId: string; apiKey: string }
interface Held { id: string; leaseEpoch: number; runner: Runner; value: string }

describeIntegration('masked value sync hand-out (PG)', () => {
  let store: SecretStoreApp;
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runners: Runner[];
  /** One repo per runner, each with its own value under the same name. */
  let repoIds: string[];
  let sequence = 0;
  const savedWait = process.env[ENV_WAIT];

  const post = (runner: Runner, over: Partial<SyncRequest>) =>
    request(server).post('/api/fleet/runner/sync').set({ Authorization: `Bearer ${runner.apiKey}` }).send(syncBody(over));
  const sync = async (runner: Runner, over: Partial<SyncRequest> = {}) =>
    data<SyncResponse>(await post(runner, over).expect(200));

  /** A job pinned to the runner, acked and reported RUNNING. */
  const startRunning = async (runner: Runner, repoId: string, feature: string) => {
    const { job } = data<{ job: { id: string; leaseEpoch: number } }>(
      await request(server).post('/api/projects/web/fleet/jobs').set({ Authorization: `Bearer ${world.tokens.dev}` })
        .send({ repoId, command: 'RUN', maxCostUsd: 5, feature, pinnedRunnerId: runner.runnerId }).expect(201),
    );
    const assign = (await sync(runner)).commands.find((c) => c.jobId === job.id && c.type === 'ASSIGN');
    if (assign === undefined) throw new Error(`no ASSIGN delivered for job ${job.id}`);
    await sync(runner, {
      commandAcks: [{ commandId: assign.commandId, leaseEpoch: job.leaseEpoch, result: 'ok' }],
      jobs: [{ jobId: job.id, leaseEpoch: job.leaseEpoch, events: [{ seq: 1, type: 'state', payload: { to: 'RUNNING' } }] }],
    });
    return job;
  };

  /** A repo-scoped metadata row written straight into PG, and its value put in the store. */
  const createSecret = async (name: string, value: string, repoId: string, masked = true) => {
    sequence += 1;
    const storeKey = `low/masked-${sequence}/1`;
    await app.get<SecretStoreRegistry>(SECRET_STORE_REGISTRY, { strict: false }).storeById('bao').put(storeKey, value);
    return prisma.secret.create({
      data: {
        scope: 'REPO', scopeKey: scopeKeyFor({ scope: 'REPO', projectId: world.projectId, repoId }),
        projectId: world.projectId, repoId, name, storeId: 'bao', storeKey,
        level: masked ? 'STANDARD' : 'LOW',
        deliveries: [masked ? 'MASKED_VARIABLE' : 'JOB_VARIABLE'],
        ...(masked ? { maskHosts: ['api.example.com'] } : {}),
        createdById: world.ids.root, updatedById: world.ids.root,
      },
    });
  };

  /** Each runner holding one running job, whose repo has its own `API_KEY`. */
  const startBoth = async (): Promise<Held[]> => {
    const held: Held[] = [];
    for (const [index, runner] of runners.entries()) {
      const value = `key-${index}-${SENTINEL}`;
      await createSecret('API_KEY', value, repoIds[index]);
      held.push({ ...(await startRunning(runner, repoIds[index], `masked-${index}-${sequence}`)), runner, value });
    }
    return held;
  };

  const ask = (runner: Runner, job: { id: string; leaseEpoch: number }, ...names: string[]) =>
    sync(runner, { maskedValueRequests: names.map((name) => ({ jobId: job.id, leaseEpoch: job.leaseEpoch, name })) });

  beforeAll(async () => {
    process.env[ENV_WAIT] = '0';
    await resetDb();
    store = await bootSecretStoreApp();
    app = store.app;
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runners = [
      await enrollRunner(server, world.tokens.root, 'masked-box-a'),
      await enrollRunner(server, world.tokens.root, 'masked-box-b'),
    ];
    const other = await prisma.fleetRepo.create({
      data: {
        projectId: world.projectId, provider: 'github', owner: 'acme', name: 'tools', defaultBranch: 'main',
        githubInstallationId: BigInt(77), createdById: world.ids.root,
      },
    });
    repoIds = [world.repoId, other.id];
  }, 60_000);

  afterAll(async () => {
    await store?.close();
    if (savedWait === undefined) delete process.env[ENV_WAIT];
    else process.env[ENV_WAIT] = savedWait;
  });

  afterEach(async () => {
    store.fake.setMode('ok');
    await prisma.secretIssue.deleteMany();
    await prisma.secret.deleteMany();
    await prisma.fleetActivity.deleteMany({ where: { action: 'secret.issued' } });
    await prisma.fleetCommand.deleteMany({ where: { runnerId: { in: runners.map((runner) => runner.runnerId) } } });
    await prisma.fleetJob.updateMany({
      where: { state: { in: ['ASSIGNED', 'RUNNING', 'UPLOADING'] } },
      data: { state: 'COMPLETED' },
    });
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('gives each runner the value of its own job only', async () => {
    const [first, second] = await startBoth();

    for (const job of [first, second]) {
      const response = await ask(job.runner, job, 'API_KEY');

      expect(response.maskedValueErrors).toEqual([]);
      expect(response.maskedValues).toEqual([{ jobId: job.id, name: 'API_KEY', value: job.value }]);
    }
  });

  it('gives a runner nothing of the job another runner holds', async () => {
    const [first, second] = await startBoth();

    const response = await ask(first.runner, second, 'API_KEY');

    expect(response.maskedValues).toEqual([]);
    expect(response.maskedValueErrors).toEqual([]);
    expect(JSON.stringify(response)).not.toContain(SENTINEL);
    expect(await prisma.secretIssue.count()).toBe(0);
  });

  it('records a version once, at the STANDARD level', async () => {
    const [job] = await startBoth();

    await ask(job.runner, job, 'API_KEY');
    await ask(job.runner, job, 'API_KEY');

    expect(await prisma.secretIssue.count({ where: { jobId: job.id } })).toBe(1);
    const rows = await prisma.fleetActivity.findMany({ where: { jobId: job.id, action: 'secret.issued' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: 'RUNNER', actorId: job.runner.runnerId, projectId: world.projectId,
      responsibleUserId: world.ids.dev, payload: { name: 'API_KEY', level: 'STANDARD', scope: 'REPO', version: 1 },
    });
  });

  it('refuses a low variable and an unknown name, and answers the masked one beside them', async () => {
    const [job] = await startBoth();
    await createSecret('PLAIN_KEY', `plain-${SENTINEL}`, repoIds[0], false);

    const response = await ask(job.runner, job, 'API_KEY', 'PLAIN_KEY', 'MISSING_KEY');

    expect(response.maskedValues).toEqual([{ jobId: job.id, name: 'API_KEY', value: job.value }]);
    expect(response.maskedValueErrors).toEqual([
      { jobId: job.id, name: 'MISSING_KEY', reason: 'not_eligible' },
      { jobId: job.id, name: 'PLAIN_KEY', reason: 'not_eligible' },
    ]);
  });

  it('answers not_usable for a stored value that no header can hold', async () => {
    const [job] = await startBoth();
    await createSecret('TWO_LINES', `one\ntwo-${SENTINEL}`, repoIds[0]);

    const response = await ask(job.runner, job, 'TWO_LINES');

    expect(response.maskedValues).toEqual([]);
    expect(response.maskedValueErrors).toEqual([{ jobId: job.id, name: 'TWO_LINES', reason: 'not_usable' }]);
  });

  it('answers store_unavailable and no value while the store is locked', async () => {
    const [job] = await startBoth();
    store.fake.setMode('locked');

    const response = await ask(job.runner, job, 'API_KEY');

    expect(response.maskedValues).toEqual([]);
    expect(response.maskedValueErrors).toEqual([{ jobId: job.id, name: 'API_KEY', reason: 'store_unavailable' }]);
    expect(await prisma.secretIssue.count()).toBe(0);
  });

  it('answers variable requests and masked value requests of one job in one sync', async () => {
    const [job] = await startBoth();
    await createSecret('PLAIN_KEY', `plain-${SENTINEL}`, repoIds[0], false);
    const lease = { jobId: job.id, leaseEpoch: job.leaseEpoch };

    const response = await sync(job.runner, {
      variableRequests: [{ ...lease, masked: true }],
      maskedValueRequests: [{ ...lease, name: 'API_KEY' }],
    });

    expect(response.jobVariableErrors).toEqual([]);
    expect(response.jobVariables).toEqual([{
      jobId: job.id,
      variables: [{ name: 'PLAIN_KEY', value: `plain-${SENTINEL}` }],
      masked: [{ name: 'API_KEY', hosts: ['api.example.com'] }],
    }]);
    expect(response.maskedValueErrors).toEqual([]);
    expect(response.maskedValues).toEqual([{ jobId: job.id, name: 'API_KEY', value: job.value }]);
    expect(await prisma.secretIssue.count({ where: { jobId: job.id } })).toBe(2);
  });

  it('carries the masked keys only for a request that had them', async () => {
    expect(await sync(runners[0], { maskedValueRequests: [] })).toMatchObject({ maskedValues: [], maskedValueErrors: [] });

    const without = await sync(runners[0]);

    expect(without).not.toHaveProperty('maskedValues');
    expect(without).not.toHaveProperty('maskedValueErrors');
  });

  it('refuses a malformed name without repeating it', async () => {
    const response = await post(runners[0], {
      maskedValueRequests: [{ jobId: 'j1', leaseEpoch: 1, name: `not a name ${SENTINEL}` }],
    }).expect(400);

    expect(response.text).not.toContain(SENTINEL);
  });

  it('leaves no value in the activity, issue, audit or command tables', async () => {
    const jobs = await startBoth();

    for (const job of jobs) {
      // The values were handed out, so the scan below covers what handing them out writes.
      expect((await ask(job.runner, job, 'API_KEY')).maskedValues?.[0]?.value).toBe(job.value);
    }
    for (const table of ['FleetActivity', 'SecretIssue', 'AuditEntry', 'FleetCommand']) {
      const [{ total, leaked }] = await prisma.$queryRawUnsafe<{ total: number; leaked: number }[]>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE t::text LIKE '%${SENTINEL}%')::int AS leaked FROM "${table}" t`,
      );
      expect({ table, leaked }).toEqual({ table, leaked: 0 });
      // A scan of an empty table would prove nothing.
      expect({ table, scanned: total > 0 }).toEqual({ table, scanned: true });
    }
  });
});

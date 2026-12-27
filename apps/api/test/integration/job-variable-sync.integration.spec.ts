import { canRunDbTests } from '../helpers/test-environment';
/**
 * Job variables handed to runners through POST /fleet/runner/sync (PG, with an in-process secret store).
 * Run: cd apps/api && bun run test:scoped test/integration/job-variable-sync.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../src/generated/prisma/client';
import type { ChatThreadKind, ThreadMode } from '../../src/fleet/common/thread-jobs';
import type { SyncRequest, SyncResponse } from '../../src/fleet/common/protocol';
import { scopeKeyFor, type ProviderCredentialScope } from '../../src/fleet/provider-credentials/provider-credential.domain';
import { JobVariableReader } from '../../src/fleet/secrets/job-variable.reader';
import { SECRET_STORE_REGISTRY, type SecretStoreRegistry } from '../../src/fleet/secrets/store/secret-store-registry';
import { expectGuardActive, fixtureDb } from '../helpers/action-context';
import { enrollRunner, FleetHttpWorld, seedFleetHttpWorld, syncBody } from '../helpers/fleet-fixtures';
import { data } from '../helpers/http-app';
import { resetDb } from '../helpers/reset-db';
import { createTestPrismaClient } from '../helpers/test-prisma';
import { bootSecretStoreApp, type SecretStoreApp } from '../helpers/secret-store-fixture';
import { seedThreadJobFor } from '../helpers/thread-fixtures';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const ENV_WAIT = 'FLEET_SYNC_WAIT_MS';
/** In every stored value, so one scan of the tables finds any copy of any of them. */
const SENTINEL = 'sentinel-7f3a9c';

describeIntegration('job variable sync hand-out (PG)', () => {
  let store: SecretStoreApp;
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  /** A second repo of the same project, so one runner can hold two active jobs at once. */
  let otherRepoId: string;
  let sequence = 0;
  const savedWait = process.env[ENV_WAIT];

  const sync = async (over: Partial<SyncRequest> = {}) =>
    data<SyncResponse>(await request(server).post('/api/fleet/runner/sync')
      .set({ Authorization: `Bearer ${runner.apiKey}` }).send(syncBody(over)).expect(200));
  const dispatch = async (feature: string, repoId: string) =>
    data<{ job: { id: string; leaseEpoch: number } }>(
      await request(server).post('/api/projects/web/fleet/jobs').set({ Authorization: `Bearer ${world.tokens.dev}` })
        .send({ repoId, command: 'RUN', maxCostUsd: 5, feature }).expect(201),
    ).job;

  /** Dispatch, take the ASSIGN, ack it and report RUNNING: a held job with a clean command queue. */
  const startRunning = async (feature: string, repoId = world.repoId) => {
    const job = await dispatch(feature, repoId);
    const assign = (await sync()).commands.find((c) => c.jobId === job.id && c.type === 'ASSIGN');
    if (assign === undefined) throw new Error(`no ASSIGN delivered for job ${job.id}`);
    await sync({
      commandAcks: [{ commandId: assign.commandId, leaseEpoch: job.leaseEpoch, result: 'ok' }],
      jobs: [{ jobId: job.id, leaseEpoch: job.leaseEpoch, events: [{ seq: 1, type: 'state', payload: { to: 'RUNNING' } }] }],
    });
    return job;
  };

  /** A RUNNING thread session held by this suite's runner, its thread in the mode asked for. */
  const startThread = async (kind: ChatThreadKind, mode: ThreadMode) => {
    // One active thread per repository and feature, and threads outlive their test.
    sequence += 1;
    const seed = await seedThreadJobFor(prisma, world, runner, { kind, feature: `variables-thread-${sequence}` });
    await prisma.chatThread.update({ where: { id: seed.threadId }, data: { mode } });
    return { id: seed.jobId, leaseEpoch: 1, threadId: seed.threadId };
  };

  /** A metadata row written straight into PG, and its value put in the store (management has its own specs). */
  const createSecret = async (name: string, value: string, scope: ProviderCredentialScope = 'GLOBAL', repoId = world.repoId) => {
    sequence += 1;
    const projectId = scope === 'GLOBAL' ? null : world.projectId;
    const scopedRepoId = scope === 'REPO' ? repoId : null;
    const storeKey = `low/variable-${sequence}/1`;
    await app.get<SecretStoreRegistry>(SECRET_STORE_REGISTRY, { strict: false }).storeById('bao').put(storeKey, value);
    return prisma.secret.create({
      data: {
        scope, scopeKey: scopeKeyFor({ scope, projectId, repoId: scopedRepoId }), projectId, repoId: scopedRepoId,
        name, level: 'LOW', deliveries: ['JOB_VARIABLE'], storeId: 'bao', storeKey,
        createdById: world.ids.root, updatedById: world.ids.root,
      },
    });
  };

  const ask = (...jobs: Array<{ id: string; leaseEpoch: number }>) =>
    sync({ variableRequests: jobs.map((job) => ({ jobId: job.id, leaseEpoch: job.leaseEpoch })) });
  const issuedRows = (jobId: string) =>
    prisma.fleetActivity.findMany({ where: { jobId, action: 'secret.issued' }, orderBy: { entityId: 'asc' } });
  const issueCount = (jobId: string) => prisma.secretIssue.count({ where: { jobId } });

  beforeAll(async () => {
    process.env[ENV_WAIT] = '0';
    await resetDb();
    store = await bootSecretStoreApp();
    app = store.app;
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'variable-box');
    otherRepoId = (await prisma.fleetRepo.create({
      data: {
        projectId: world.projectId, provider: 'github', owner: 'acme', name: 'tools', defaultBranch: 'main',
        githubInstallationId: BigInt(77), createdById: world.ids.root,
      },
    })).id;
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
    await prisma.fleetCommand.deleteMany({ where: { runnerId: runner.runnerId } });
    await prisma.fleetJob.updateMany({
      where: { state: { in: ['ASSIGNED', 'RUNNING', 'UPLOADING'] } },
      data: { state: 'COMPLETED' },
    });
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('hands a running RUN job its variables, REPO over PROJECT over GLOBAL, in name order', async () => {
    const job = await startRunning('variables-grant');
    await createSecret('SHARED', `global-shared-${SENTINEL}`);
    await createSecret('SHARED', `project-shared-${SENTINEL}`, 'PROJECT');
    await createSecret('SHARED', `repo-shared-${SENTINEL}`, 'REPO');
    await createSecret('MIDDLE', `global-middle-${SENTINEL}`);
    await createSecret('MIDDLE', `project-middle-${SENTINEL}`, 'PROJECT');
    await createSecret('ALPHA', `global-alpha-${SENTINEL}`);
    await createSecret('ELSEWHERE', `other-repo-${SENTINEL}`, 'REPO', otherRepoId);

    const response = await ask(job);

    expect(response.jobVariableErrors).toEqual([]);
    expect(response.jobVariables).toEqual([{
      jobId: job.id,
      variables: [
        { name: 'ALPHA', value: `global-alpha-${SENTINEL}` },
        { name: 'MIDDLE', value: `project-middle-${SENTINEL}` },
        { name: 'SHARED', value: `repo-shared-${SENTINEL}` },
      ],
    }]);
  });

  it('gives a RUN job that asks the name and hosts of a masked repository secret, and neither value', async () => {
    const job = await startRunning('variables-masked');
    await createSecret('API_KEY', `global-low-${SENTINEL}`);
    const masked = await createSecret('API_KEY', `repo-masked-${SENTINEL}`, 'REPO');
    await prisma.secret.update({
      where: { id: masked.id },
      data: { level: 'STANDARD', deliveries: ['MASKED_VARIABLE'], maskHosts: ['api.example.com'] },
    });

    const response = await sync({ variableRequests: [{ jobId: job.id, leaseEpoch: job.leaseEpoch, masked: true }] });

    expect(response.jobVariableErrors).toEqual([]);
    expect(response.jobVariables).toEqual([
      { jobId: job.id, variables: [], masked: [{ name: 'API_KEY', hosts: ['api.example.com'] }] },
    ]);
    expect(JSON.stringify(response)).not.toContain(SENTINEL);
    expect(await issueCount(job.id)).toBe(0);
  });

  it('leaves a wider LOW value delivered when the narrower masked secret of the name is disabled', async () => {
    const job = await startRunning('variables-masked-disabled');
    await createSecret('API_KEY', `global-low-${SENTINEL}`);
    const masked = await createSecret('API_KEY', `repo-masked-${SENTINEL}`, 'REPO');
    await prisma.secret.update({
      where: { id: masked.id },
      data: { level: 'STANDARD', deliveries: ['MASKED_VARIABLE'], maskHosts: ['api.example.com'], disabledAt: new Date() },
    });

    const response = await sync({ variableRequests: [{ jobId: job.id, leaseEpoch: job.leaseEpoch, masked: true }] });

    expect(response.jobVariableErrors).toEqual([]);
    expect(response.jobVariables).toEqual([
      { jobId: job.id, variables: [{ name: 'API_KEY', value: `global-low-${SENTINEL}` }], masked: [] },
    ]);
  });

  it('carries both keys when nothing was requested', async () => {
    const response = await sync();

    expect(response).toMatchObject({ jobVariables: [], jobVariableErrors: [] });
  });

  it('records one issue row and one secret.issued row per version, however often the job asks', async () => {
    const job = await startRunning('variables-dedupe');
    const secret = await createSecret('TOKEN_ONE', `one-${SENTINEL}`);

    const first = await ask(job);
    const second = await ask(job);

    expect(second.jobVariables).toEqual(first.jobVariables);
    expect(first.jobVariables).toHaveLength(1);
    expect(await issueCount(job.id)).toBe(1);
    const rows = await issuedRows(job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: 'RUNNER', actorId: runner.runnerId, entityType: 'secret', entityId: secret.id,
      projectId: world.projectId, responsibleUserId: world.ids.dev,
      payload: { name: 'TOKEN_ONE', level: 'LOW', scope: 'GLOBAL', version: 1 },
    });
  });

  it('gives a stale lease nothing and queues ABANDON', async () => {
    const job = await startRunning('variables-stale');
    await createSecret('ALPHA', `alpha-${SENTINEL}`);

    const response = await sync({ variableRequests: [{ jobId: job.id, leaseEpoch: job.leaseEpoch + 5 }] });

    expect(response.jobVariables).toEqual([]);
    expect(response.jobVariableErrors).toEqual([]);
    expect(JSON.stringify(response)).not.toContain(SENTINEL);
    expect(await prisma.fleetCommand.count({ where: { jobId: job.id, type: 'ABANDON' } })).toBe(1);
    expect(await issueCount(job.id)).toBe(0);
  });

  it('answers two overlapping syncs naming the same jobs in opposite order', async () => {
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { capacity: 2 } });
    try {
      const first = await startRunning('variables-batch-a');
      const second = await startRunning('variables-batch-b', otherRepoId);
      await createSecret('ALPHA', `alpha-${SENTINEL}`);
      await createSecret('BETA', `beta-${SENTINEL}`);

      const [a, b] = await Promise.all([ask(first, second), ask(second, first)]);

      for (const response of [a, b]) {
        expect(response.jobVariableErrors).toEqual([]);
        expect(response.jobVariables.map((grant) => grant.jobId).sort()).toEqual([first.id, second.id].sort());
      }
      expect(await issuedRows(first.id)).toHaveLength(2);
      expect(await issuedRows(second.id)).toHaveLength(2);
    } finally {
      await prisma.runner.update({ where: { id: runner.runnerId }, data: { capacity: 1 } });
    }
  });

  it('answers store_unavailable and no value while the store is locked', async () => {
    const job = await startRunning('variables-locked');
    await createSecret('ALPHA', `alpha-${SENTINEL}`);
    store.fake.setMode('locked');

    const response = await ask(job);

    expect(response.jobVariables).toEqual([]);
    expect(response.jobVariableErrors).toEqual([{ jobId: job.id, reason: 'store_unavailable' }]);
    expect(JSON.stringify(response)).not.toContain(SENTINEL);
    expect(await issueCount(job.id)).toBe(0);
  });

  it('gives nothing when the lease changes while the values are read', async () => {
    const job = await startRunning('variables-released');
    await createSecret('ALPHA', `alpha-${SENTINEL}`);
    const reader = app.get(JobVariableReader, { strict: false });
    const resolve = reader.resolve.bind(reader);
    // An unguarded client: this write stands for another request's, so it must not be tallied to the sync's.
    const elsewhere = createTestPrismaClient();
    const spy = vi.spyOn(reader, 'resolve').mockImplementationOnce(async (scope) => {
      const resolution = await resolve(scope);
      await elsewhere.fleetJob.update({ where: { id: job.id }, data: { leaseEpoch: job.leaseEpoch + 1 } });
      return resolution;
    });
    try {
      const response = await ask(job);

      expect(spy).toHaveBeenCalledTimes(1);
      expect(response.jobVariables).toEqual([]);
      expect(response.jobVariableErrors).toEqual([]);
      expect(await issueCount(job.id)).toBe(0);
      expect(await issuedRows(job.id)).toEqual([]);
      expect(await prisma.fleetCommand.count({ where: { jobId: job.id, type: 'ABANDON', leaseEpoch: job.leaseEpoch } })).toBe(1);
    } finally {
      spy.mockRestore();
      await elsewhere.$disconnect();
    }
  });

  it('hands an ask thread of a repository the repository value, and a project thread the project value', async () => {
    await createSecret('SHARED', `project-${SENTINEL}`, 'PROJECT');
    await createSecret('SHARED', `repo-${SENTINEL}`, 'REPO');
    const repo = await startThread('REPO', 'ask');
    const project = await startThread('PROJECT', 'full');

    const { jobVariables } = await ask(repo, project);

    const valueOf = (id: string) => jobVariables?.find((grant) => grant.jobId === id)?.variables;
    expect(valueOf(repo.id)).toEqual([{ name: 'SHARED', value: `repo-${SENTINEL}` }]);
    expect(valueOf(project.id)).toEqual([{ name: 'SHARED', value: `project-${SENTINEL}` }]);
    expect(await issueCount(repo.id)).toBe(1);
  });

  it('hands a read thread nothing', async () => {
    await createSecret('SHARED', `project-${SENTINEL}`, 'PROJECT');
    const job = await startThread('REPO', 'read');

    const response = await ask(job);

    expect(response.jobVariableErrors).toEqual([{ jobId: job.id, reason: 'not_eligible' }]);
    expect(JSON.stringify(response)).not.toContain(SENTINEL);
  });

  it('hands an archived thread nothing, though its job was not cancelled', async () => {
    await createSecret('SHARED', `project-${SENTINEL}`, 'PROJECT');
    const job = await startThread('REPO', 'ask');
    await prisma.chatThread.update({ where: { id: job.threadId }, data: { status: 'ARCHIVED' } });

    const response = await ask(job);

    expect(response.jobVariableErrors).toEqual([{ jobId: job.id, reason: 'job_not_active' }]);
    expect(JSON.stringify(response)).not.toContain(SENTINEL);
  });

  it('leaves no value in the activity, issue, audit or command tables', async () => {
    const job = await startRunning('variables-sentinel');
    await createSecret('ALPHA', `alpha-${SENTINEL}`);
    await createSecret('BETA', `beta-${SENTINEL}`, 'PROJECT');

    const thread = await startThread('REPO', 'ask');

    const response = await ask(job, thread);

    // Both kinds received the values, so the scan below covers what both of them write.
    for (const { id } of [job, thread]) {
      expect(response.jobVariables?.find((grant) => grant.jobId === id)?.variables).toEqual([
        { name: 'ALPHA', value: `alpha-${SENTINEL}` },
        { name: 'BETA', value: `beta-${SENTINEL}` },
      ]);
      expect(await issueCount(id)).toBe(2);
      expect(await issuedRows(id)).toHaveLength(2);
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

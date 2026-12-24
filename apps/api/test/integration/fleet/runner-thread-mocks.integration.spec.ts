import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mock-publish: the runner-only, lease-fenced route that serves the approved version of a thread's mock.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/runner-thread-mocks.integration.spec.ts
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { MocksService } from '../../../src/fleet/mocks/mocks.service';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 120_000;
const HTML = '<!doctype html><html><body><p>one</p></body></html>';
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

describeIntegration('runner thread mock read (PG, mock-publish)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let mocks: MocksService;
  let runnerId: string;
  let runnerKey: string;
  let otherRunnerKey: string;
  let artifactDir: string;
  let seq = 0;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];
  const savedThreadsEnabled = process.env['FLEET_THREADS_ENABLED'];
  const THREAD_CAPS: RunnerCapabilities = {
    ...FLEET_CAPS, threadWrite: true, projectThreads: true, workspaceThreads: true, threadModes: true,
    threadBackends: { native: ['m1'], acp: [] },
  };
  const runnerAuth = () => ({ Authorization: `Bearer ${runnerKey}` });
  const userAuth = () => ({ Authorization: `Bearer ${world.tokens.dev}` });

  const createThreadJob = async () => {
    const threadId = data<{ id: string }>(await request(server).post('/api/projects/web/threads').set(userAuth()).send({
      repoId: world.repoId, feature: `runner-mock-${++seq}`, title: `Runner mock ${seq}`, backend: { kind: 'native', model: 'm1' },
    }).expect(201)).id;
    await request(server).post(`/api/projects/web/threads/${threadId}/messages`).set(userAuth())
      .send({ text: 'mock', clientMessageId: `runner-mock-${++seq}` }).expect(201);
    const job = await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' } });
    await prisma.fleetJob.update({ where: { id: job.id }, data: { state: 'RUNNING', runnerId, leaseEpoch: 17 } });
    return { jobId: job.id, threadId };
  };
  const approve = (mockId: string, version: number) => request(server)
    .put(`/api/projects/web/mocks/${mockId}/approval`).set(userAuth()).send({ version }).expect(200);
  /** A RUNNING thread job with a two-version mock of its thread, version 1 approved. */
  const createJobWithMock = async () => {
    const job = await createThreadJob();
    const actor = { type: 'USER' as const, id: world.ids.dev };
    const publish = (html: string, mockId?: string) => withTestActor(actor, () => mocks.publish(
      actor, { threadId: job.threadId, projectId: world.projectId, jobId: job.jobId, toolCallId: `runner-mock-call-${++seq}` },
      { title: 'Inbox row', html, mockId },
    ));
    const { mockId } = await publish(HTML);
    await publish(HTML.replace('one', 'two'), mockId);
    await approve(mockId, 1);
    return { ...job, mockId };
  };
  const read = (jobId: string, mockId: string, version: number | string = 1, leaseEpoch: number = 17, auth = runnerAuth()) =>
    request(server)
      .get(`/api/fleet/runner/jobs/${jobId}/thread-mocks/${mockId}/versions/${version}?leaseEpoch=${leaseEpoch}`)
      .set(auth);
  const expectStored = async (jobId: string, mockId: string, version: number, html: string) => {
    const response = await read(jobId, mockId, version).expect(200);
    const stored = await prisma.mockVersion.findFirstOrThrow({ where: { mockId, version } });
    const body = Buffer.from(response.body);
    expect(body.toString('utf8')).toBe(html);
    expect(sha256(body)).toBe(stored.sha256);
    expect(response.headers['content-type']).toBe('application/octet-stream');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-disposition']).toBe('attachment; filename="mock.html"');
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-mock-runner-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    mocks = app.get(MocksService, { strict: false });
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
    ({ runnerId, apiKey: runnerKey } = await enrollRunner(server, world.tokens.root, 'mock-reader', { capabilities: THREAD_CAPS }));
    ({ apiKey: otherRunnerKey } = await enrollRunner(server, world.tokens.root, 'other-mock-reader', { capabilities: THREAD_CAPS }));
  }, TIMEOUT);

  beforeEach(() => resetThrottle(app));

  afterAll(async () => {
    try { await app?.close(); } finally {
      if (savedArtifactDir === undefined) delete process.env['FLEET_ARTIFACT_DIR']; else process.env['FLEET_ARTIFACT_DIR'] = savedArtifactDir;
      if (savedThreadsEnabled === undefined) delete process.env['FLEET_THREADS_ENABLED']; else process.env['FLEET_THREADS_ENABLED'] = savedThreadsEnabled;
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  it('the lease holder reads the stored bytes of the approved version', async () => {
    const { jobId, mockId } = await createJobWithMock();

    await expectStored(jobId, mockId, 1, HTML);
  });

  it('a version that is not the approved one answers 404, and approving another moves the 404', async () => {
    const { jobId, mockId } = await createJobWithMock();
    await read(jobId, mockId, 2).expect(404);

    await approve(mockId, 2);

    await read(jobId, mockId, 1).expect(404);
    await expectStored(jobId, mockId, 2, HTML.replace('one', 'two'));
  });

  it("another thread's mock answers 404", async () => {
    const first = await createJobWithMock();
    const second = await createThreadJob();

    const response = await read(second.jobId, first.mockId).expect(404);

    const missing = await read(second.jobId, 'missing-mock').expect(404);

    expect(response.body.message).toContain('Mock not found');
    expect(missing.body.message).toBe(response.body.message);
  });

  it('an archived mock and a malformed version answer 404', async () => {
    const { jobId, mockId } = await createJobWithMock();
    await read(jobId, mockId, 'one').expect(404);

    await prisma.mock.update({ where: { id: mockId }, data: { status: 'ARCHIVED' } });

    await read(jobId, mockId).expect(404);
  });

  it('an approved version whose bytes have expired answers 410', async () => {
    const { jobId, mockId } = await createJobWithMock();
    await prisma.mockVersion.updateMany({ where: { mockId, version: 1 }, data: { expiredAt: new Date() } });

    await read(jobId, mockId).expect(410);
  });

  it('another runner and a stale lease answer 409', async () => {
    const { jobId, mockId } = await createJobWithMock();

    await read(jobId, mockId, 1, 16).expect(409);
    await read(jobId, mockId, 1, 17, { Authorization: `Bearer ${otherRunnerKey}` }).expect(409);
  });

  it('a user JWT is refused with 403', async () => {
    const { jobId, mockId } = await createJobWithMock();

    await read(jobId, mockId, 1, 17, userAuth()).expect(403);
  });
});

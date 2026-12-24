import { canRunDbTests } from '../../helpers/test-environment';
import { createHash } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data } from '../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 120_000;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
function png(seed: number): Buffer {
  const bytes = Buffer.alloc(512 + seed, 0x20);
  Buffer.from(PNG_SIGNATURE).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  Buffer.from('IHDR').copy(bytes, 12);
  bytes.writeUInt32BE(4, 16);
  bytes.writeUInt32BE(4, 20);
  bytes[24] = 8;
  bytes[25] = 6;
  return bytes;
}
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

describeIntegration('runner thread image read (PG, thread-images US-009)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runnerId: string;
  let runnerKey: string;
  let otherRunnerId: string;
  let otherRunnerKey: string;
  let artifactDir: string;
  let seq = 0;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];
  const savedThreadsEnabled = process.env['FLEET_THREADS_ENABLED'];
  const THREAD_CAPS: RunnerCapabilities = {
    ...FLEET_CAPS, threadWrite: true, projectThreads: true, workspaceThreads: true, threadModes: true,
    threadBackends: { native: ['m1'], acp: [] }, threadImages: true,
  };
  const runnerAuth = () => ({ Authorization: `Bearer ${runnerKey}` });
  const userAuth = () => ({ Authorization: `Bearer ${world.tokens.dev}` });
  const upload = async () => {
    const body = png(++seq);
    const row = data<{ id: string }>(await request(server).post('/api/projects/web/thread-images')
      .set({ ...userAuth(), 'content-type': 'image/png' }).send(body).expect(201));
    return { id: row.id, body };
  };
  const createThread = async () => data<{ id: string }>(await request(server).post('/api/projects/web/threads').set(userAuth()).send({
    repoId: world.repoId, feature: `runner-image-${++seq}`, title: `Runner image ${seq}`, backend: { kind: 'native', model: 'm1' },
  }).expect(201)).id;
  const createImageJob = async (state: string = 'RUNNING') => {
    const threadId = await createThread();
    const image = await upload();
    await request(server).post(`/api/projects/web/threads/${threadId}/messages`).set(userAuth()).send({
      text: 'image', imageIds: [image.id], clientMessageId: `runner-image-${++seq}`,
    }).expect(201);
    const job = await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' } });
    await prisma.fleetJob.update({ where: { id: job.id }, data: { state, runnerId, leaseEpoch: 17 } });
    return { jobId: job.id, image, threadId };
  };
  const read = (jobId: string, imageId: string, leaseEpoch: number | string | undefined = 17, auth = runnerAuth()) => {
    const query = leaseEpoch === undefined ? '' : `?leaseEpoch=${leaseEpoch}`;
    return request(server).get(`/api/fleet/runner/jobs/${jobId}/thread-images/${imageId}${query}`).set(auth);
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-image-runner-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
    ({ runnerId, apiKey: runnerKey } = await enrollRunner(server, world.tokens.root, 'image-reader', { capabilities: THREAD_CAPS }));
    ({ runnerId: otherRunnerId, apiKey: otherRunnerKey } = await enrollRunner(server, world.tokens.root, 'other-image-reader', { capabilities: THREAD_CAPS }));
  }, TIMEOUT);

  afterAll(async () => {
    try { await app?.close(); } finally {
      if (savedArtifactDir === undefined) delete process.env['FLEET_ARTIFACT_DIR']; else process.env['FLEET_ARTIFACT_DIR'] = savedArtifactDir;
      if (savedThreadsEnabled === undefined) delete process.env['FLEET_THREADS_ENABLED']; else process.env['FLEET_THREADS_ENABLED'] = savedThreadsEnabled;
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  it('F1: missing job answers 404 before absent or malformed leaseEpoch validation', async () => {
    for (const leaseEpoch of [undefined, 'not-a-number']) {
      const response = await read('missing-job', 'missing-image', leaseEpoch).expect(404);
      expect(response.body.ret).not.toBe(0);
    }
  });

  it('AC-1: current holder reads attached image bytes as application/octet-stream', async () => {
    const { jobId, image } = await createImageJob();
    const response = await read(jobId, image.id).expect(200);
    expect(Buffer.from(response.body)).toEqual(image.body);
    expect(response.headers['content-type']).toBe('application/octet-stream');
  });

  it('AC-2: stale lease answers 409', async () => {
    const { jobId, image } = await createImageJob();
    await read(jobId, image.id, 16).expect(409);
  });

  it('AC-3: a different runner answers 409', async () => {
    const { jobId, image } = await createImageJob();
    expect(otherRunnerId).not.toBe(runnerId);
    await read(jobId, image.id, 17, { Authorization: `Bearer ${otherRunnerKey}` }).expect(409);
  });

  it('AC-4: terminal job state answers 409', async () => {
    const { jobId, image } = await createImageJob('COMPLETED');
    await read(jobId, image.id).expect(409);
  });

  it('AC-5: non-THREAD job answers 404', async () => {
    const { jobId, image } = await createImageJob();
    await prisma.fleetJob.update({ where: { id: jobId }, data: { command: 'RULE' } });
    const response = await read(jobId, image.id).expect(404);
    expect(response.body.message).toContain('Image not found');
  });

  it('AC-6: image attached to another thread answers 404', async () => {
    const first = await createImageJob();
    const second = await createImageJob();
    const response = await read(second.jobId, first.image.id).expect(404);
    expect(response.body.message).toContain('Image not found');
  });

  it('AC-7: expired image answers 410', async () => {
    const { jobId, image } = await createImageJob();
    await prisma.chatImage.update({ where: { id: image.id }, data: { expiredAt: new Date() } });
    await read(jobId, image.id).expect(410);
  });

  it('AC-8: user principal is refused with 403', async () => {
    const { jobId, image } = await createImageJob();
    await read(jobId, image.id, 17, userAuth()).expect(403);
  });
});

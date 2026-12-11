import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { AuditRecorder } from '../../../src/audit/audit-recorder.service';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { canRunDbTests } from '../../helpers/test-environment';
import { bootHttpApp, data, loginToken, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { seedVcsConnection } from '../../helpers/seed-vcs-connection';
import { fixtureDb } from '../../helpers/action-context';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('VCS connection audit (real AppModule)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let server: Parameters<typeof request>[0];
  let token: string;
  let viewerToken: string;
  let projectId: string;
  let rootId: string;
  const previousKey = process.env.VCS_ENCRYPTION_KEY;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const connectionPath = '/api/projects/vcs-audit/vcs';

  beforeAll(async () => {
    await resetDb();
    process.env.VCS_ENCRYPTION_KEY = 'ab'.repeat(32);
    app = await bootHttpApp({ registrationEnabled: true });
    server = app.getHttpServer();
    db = fixtureDb(app);
    const registered = await request(server).post('/api/auth/register').send({
      email: 'vcs-audit-root@koda.test', name: 'Root', password: TEST_PASSWORD,
    }).expect(201);
    token = data<{ accessToken: string }>(registered).accessToken;
    const root = await db.user.findUniqueOrThrow({ where: { email: 'vcs-audit-root@koda.test' } });
    rootId = root.id;
    await request(server).post('/api/projects').set(auth())
      .send({ name: 'VCS Audit', slug: 'vcs-audit', key: 'VAU' }).expect(201);
    projectId = (await db.project.findUniqueOrThrow({ where: { slug: 'vcs-audit' } })).id;
    await request(server).post('/api/admin/users').set(auth()).send({
      email: 'vcs-audit-viewer@koda.test', name: 'Viewer', password: TEST_PASSWORD, role: 'MEMBER',
    }).expect(201);
    viewerToken = await loginToken(server, 'vcs-audit-viewer@koda.test');
    await request(server).post('/api/projects/vcs-audit/members').set(auth())
      .send({ email: 'vcs-audit-viewer@koda.test', roleKey: 'viewer' }).expect(201);
  });

  beforeEach(() => resetThrottle(app));

  afterAll(async () => {
    await app?.close();
    if (previousKey === undefined) delete process.env.VCS_ENCRYPTION_KEY;
    else process.env.VCS_ENCRYPTION_KEY = previousKey;
  });

  /**
   * US-012 removed the create and update routes, so this spec audits what the legacy routes still write:
   * a rotation and a delete, each inside the transaction of the row it changes.
   */
  it('audits rotation and delete transactionally', async () => {
    const recorder = app.get(AuditRecorder);
    const originalRecord = recorder.record.bind(recorder);
    const created = await seedVcsConnection(db, {
      projectId, provider: 'github', repoOwner: 'acme', repoName: 'app',
      encryptedToken: encryptToken('fixture-token', 'ab'.repeat(32)),
      syncMode: 'webhook', allowedAuthors: '[]', pollingIntervalMs: 600000,
      webhookSecret: 'ab'.repeat(16), isActive: true,
    });
    expect(await db.auditEntry.count({ where: { resourceId: created.id } })).toBe(0);

    // The viewer holds project.read and vcs.connection.read only: neither write reaches the recorder.
    await request(server).post(`${connectionPath}/webhook-secret/rotate`)
      .set({ Authorization: `Bearer ${viewerToken}` }).expect(403);
    await request(server).delete(connectionPath)
      .set({ Authorization: `Bearer ${viewerToken}` }).expect(403);
    expect(await db.auditEntry.count({ where: { resourceId: created.id } })).toBe(0);

    const beforeRotate = (await db.vcsConnection.findUniqueOrThrow({ where: { id: created.id } })).webhookSecret;
    const rotateResponse = await request(server).post(`${connectionPath}/webhook-secret/rotate`).set(auth()).expect(200);
    const rotated = data<{ webhookSecret: string }>(rotateResponse).webhookSecret;
    expect(rotated).not.toBe(beforeRotate);
    let rows = await db.auditEntry.findMany({ where: { resourceId: created.id }, orderBy: { createdAt: 'asc' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      key: 'vcs.webhook-secret.rotate', resourceType: 'vcs-connection', resourceId: created.id,
      actorType: 'USER', actorId: rootId, projectId, origin: 'rest',
      summary: 'webhook secret rotated',
    });
    expect(JSON.stringify(rows.map((row) => row.summary))).not.toContain(rotated);

    const rejectRotate = vi.spyOn(recorder, 'record').mockImplementation(async (input) => {
      if (input.key === 'vcs.webhook-secret.rotate') throw new Error('audit down');
      await originalRecord(input);
    });
    const failedRotation = await request(server).post(`${connectionPath}/webhook-secret/rotate`).set(auth());
    expect(failedRotation.status).toBeGreaterThanOrEqual(500);
    expect((await db.vcsConnection.findUniqueOrThrow({ where: { id: created.id } })).webhookSecret).toBe(rotated);
    rejectRotate.mockRestore();

    const rejectDelete = vi.spyOn(recorder, 'record').mockImplementation(async (input) => {
      if (input.key === 'vcs.connection.delete') throw new Error('audit down');
      await originalRecord(input);
    });
    const failedDelete = await request(server).delete(connectionPath).set(auth());
    expect(failedDelete.status).toBeGreaterThanOrEqual(500);
    expect(await db.vcsConnection.findUnique({ where: { id: created.id } })).not.toBeNull();
    rejectDelete.mockRestore();

    await request(server).delete(connectionPath).set(auth()).expect(204);
    rows = await db.auditEntry.findMany({ where: { resourceId: created.id }, orderBy: { createdAt: 'asc' } });
    expect(rows.at(-1)).toMatchObject({
      key: 'vcs.connection.delete', actorType: 'USER', actorId: rootId, projectId, summary: 'deleted github acme/app',
    });
    const deleteCount = rows.filter((row) => row.key === 'vcs.connection.delete').length;
    await request(server).delete(connectionPath).set(auth()).expect(404);
    expect(await db.auditEntry.count({ where: { resourceId: created.id, key: 'vcs.connection.delete' } })).toBe(deleteCount);
    const rotateCount = await db.auditEntry.count({ where: { resourceId: created.id, key: 'vcs.webhook-secret.rotate' } });
    await request(server).post(`${connectionPath}/webhook-secret/rotate`).set(auth()).expect(404);
    expect(await db.auditEntry.count({ where: { resourceId: created.id, key: 'vcs.webhook-secret.rotate' } })).toBe(rotateCount);
  });
});

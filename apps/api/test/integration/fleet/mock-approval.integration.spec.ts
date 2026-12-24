import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mock-approval-manage: approving a version against PostgreSQL — the prune exemption, the row lock that orders two
 * approvals, the audit entries and the cascade from the thread.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-approval.integration.spec.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { MockManageService } from '../../../src/fleet/mocks/mock-manage.service';
import { MockReadService } from '../../../src/fleet/mocks/mock-read.service';
import { MOCK_LIMITS } from '../../../src/fleet/mocks/mock-rules';
import { MocksService, type Published } from '../../../src/fleet/mocks/mocks.service';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const HTML = '<!doctype html><html><body><p>one</p></body></html>';

describeIntegration('fleet mock approval (PG)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let svc: MocksService;
  let manage: MockManageService;
  let threadId: string;
  let artifactDir: string;
  let savedArtifactDir: string | undefined;

  const actor = () => ({ type: 'USER' as const, id: world.ids.dev });
  const asDev = <T>(fn: () => Promise<T>) => withTestActor(actor(), fn);
  const publish = (toolCallId: string, mockId?: string): Promise<Published> =>
    asDev(() => svc.publish(
      actor(),
      { threadId, projectId: world.projectId, jobId: 'approval-job', toolCallId },
      { title: 'Inbox row', html: HTML, mockId },
    ));
  const approve = (mockId: string, version: number) =>
    asDev(() => manage.approve(actor(), world.projectId, mockId, version, false));
  const approvalEntries = (mockId: string) => prisma.auditEntry.findMany({ where: { resourceId: mockId, key: 'mock.approve' } });

  beforeAll(async () => {
    savedArtifactDir = process.env.FLEET_ARTIFACT_DIR;
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-mock-approval-'));
    process.env.FLEET_ARTIFACT_DIR = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false, listen: false });
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), prisma);
    svc = app.get(MocksService, { strict: false });
    manage = app.get(MockManageService, { strict: false });
  }, 120_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      if (savedArtifactDir === undefined) delete process.env.FLEET_ARTIFACT_DIR;
      else process.env.FLEET_ARTIFACT_DIR = savedArtifactDir;
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    const thread = await prisma.chatThread.create({
      data: {
        projectId: world.projectId, kind: 'PROJECT', title: 'Approval', createdById: world.ids.dev,
        backend: { kind: 'native', model: 'm1' }, skills: [],
      },
    });
    threadId = thread.id;
  });

  afterEach(async () => {
    await prisma.mock.deleteMany({});
  });

  it('marks the version for the thread creator, names the approver, and withdraws', async () => {
    const { mockId } = await publish('a1');
    const reads = app.get(MockReadService, { strict: false });

    await approve(mockId, 1);

    expect(await asDev(() => reads.get({ kind: 'project', projectId: world.projectId }, mockId))).toMatchObject({
      approvedVersion: 1,
      approvedAt: expect.any(Date),
      approvedBy: { type: 'USER', id: world.ids.dev, name: expect.not.stringMatching(/^Unknown$/) },
    });

    await asDev(() => manage.withdrawApproval(actor(), world.projectId, mockId, false));

    expect(await prisma.mock.findUnique({ where: { id: mockId } })).toMatchObject({
      approvedVersion: null, approvedAt: null, approvedByType: null, approvedById: null,
    });
    expect(await approvalEntries(mockId)).toHaveLength(2);
  });

  it('keeps the bytes of the approved version while publishes prune the others', async () => {
    const { mockId } = await publish('k1');
    await approve(mockId, 1);

    for (let n = 2; n <= MOCK_LIMITS.versionsKept + 1; n += 1) await publish(`k${n}`, mockId);

    const expired = await prisma.mockVersion.findMany({ where: { mockId, expiredAt: { not: null } } });
    expect(expired.map((row) => row.version)).toEqual([2]);
    expect((await asDev(() => svc.readHtml({ kind: 'project', projectId: world.projectId }, mockId, 1))).html).toBe(HTML);
  }, 120_000);

  it('two approvals of different versions started together leave one approved version', async () => {
    const { mockId } = await publish('r1');
    await publish('r2', mockId);

    await Promise.all([approve(mockId, 1), approve(mockId, 2)]);

    const mock = await prisma.mock.findUniqueOrThrow({ where: { id: mockId } });
    expect([1, 2]).toContain(mock.approvedVersion);
    expect(await approvalEntries(mockId)).toHaveLength(2);
  });

  it('two approvals of one version started together write one audit entry', async () => {
    const { mockId } = await publish('s1');

    await Promise.all([approve(mockId, 1), approve(mockId, 1)]);

    expect(await approvalEntries(mockId)).toHaveLength(1);
  });

  it('removes an approved mock with its thread', async () => {
    const { mockId } = await publish('c1');
    await approve(mockId, 1);

    await prisma.chatThread.delete({ where: { id: threadId } });

    expect(await prisma.mock.findUnique({ where: { id: mockId } })).toBeNull();
  });
});

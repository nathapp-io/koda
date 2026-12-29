/**
 * US-004: the operator's reads over HTTP — `GET /fleet/operator` and `GET /fleet/operator/findings`
 * against PostgreSQL.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/operator/operator-reads.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { Prisma, PrismaClient } from '../../../../src/generated/prisma/client';
import type { AttentionItem, AttentionKind, Severity } from '../../../../src/fleet/dashboard/dashboard.types';
import { OPERATOR_CHECK_IDS } from '../../../../src/fleet/operator/domain/operator.domain';
import { grantRole } from '../../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb } from '../../../helpers/action-context';
import { bootHttpApp, data, loginToken, TEST_PASSWORD_HASH } from '../../../helpers/http-app';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const OVERVIEW = '/api/fleet/operator';
const FINDINGS = '/api/fleet/operator/findings';

interface CheckView {
  id: string;
  enabled: boolean;
  lastRunAt: string | null;
  lastOutcome: string | null;
  openFindings: number;
}

interface OverviewView {
  generatedAt: string;
  checks: CheckView[];
  projects: Array<{ id: string; slug: string }>;
}

interface FindingView {
  id: string;
  checkId: string;
  severity: string;
  openedAt: string;
  lastSeenAt: string;
  closedAt: string | null;
  closeReason: string | null;
  item: AttentionItem;
}

interface PageView<T> {
  total: number;
  current: number;
  size: number;
  hasNext: boolean;
  hasPrev: boolean;
  records: T[];
}

/** A time well before the reads, so every fixture row's stamps are explicit. */
const BASE = new Date('2027-03-01T08:00:00.000Z').getTime();
const minute = (n: number): Date => new Date(BASE + n * 60_000);

describeIntegration('fleet operator reads (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  /** A project admin of `web`: the role is bound in the project only. */
  let projectAdminToken: string;
  let seq = 0;

  const asRoot = (): { Authorization: string } => ({ Authorization: `Bearer ${world.tokens.root}` });
  const overview = async (): Promise<OverviewView> => data<OverviewView>(await request(server).get(OVERVIEW).set(asRoot()).expect(200));
  const findings = async (query = ''): Promise<PageView<FindingView>> =>
    data<PageView<FindingView>>(await request(server).get(`${FINDINGS}${query}`).set(asRoot()).expect(200));
  const check = (body: OverviewView, id: AttentionKind): CheckView | undefined => body.checks.find((c) => c.id === id);
  const record = (page: PageView<FindingView>, id: string): FindingView | undefined => page.records.find((r) => r.id === id);

  const evidenceOf = (
    key: string, checkId: AttentionKind, severity: Severity, projectSlug: string | null,
  ): AttentionItem => ({
    key,
    kind: checkId,
    severity,
    subjectType: 'job',
    subjectId: key.slice(key.indexOf(':') + 1),
    subjectName: 'subject',
    projectSlug,
    since: '2027-03-01T07:00:00.000Z',
  });

  interface SeedFinding {
    checkId?: AttentionKind;
    severity?: Severity;
    projectId?: string | null;
    projectSlug?: string | null;
    openedAt: Date;
    closedAt?: Date | null;
    closeReason?: string | null;
  }

  const createFinding = async (over: SeedFinding): Promise<{ id: string; key: string }> => {
    const checkId = over.checkId ?? 'runner_unhealthy';
    const severity = over.severity ?? 'warning';
    const key = `${checkId}:subject-${++seq}`;
    return prisma.operatorFinding.create({
      data: {
        checkId, key, severity,
        projectId: over.projectId ?? null,
        evidence: evidenceOf(key, checkId, severity, over.projectSlug ?? null) as unknown as Prisma.InputJsonValue,
        openedAt: over.openedAt,
        lastSeenAt: over.openedAt,
        closedAt: over.closedAt ?? null,
        closeReason: over.closeReason ?? null,
      },
      select: { id: true, key: true },
    });
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);

    const projectAdmin = await prisma.user.create({
      data: { email: 'project-admin@koda.test', name: 'Project Admin', passwordHash: TEST_PASSWORD_HASH },
    });
    await grantRole(prisma, { type: 'USER', id: projectAdmin.id }, 'project-admin', world.projectId);
    projectAdminToken = await loginToken(server, 'project-admin@koda.test');
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await prisma.operatorFinding.deleteMany();
    await prisma.operatorCheck.deleteMany();
  });

  it('AC-1: an empty database answers a generatedAt and the six checks in order, each on and never run', async () => {
    const before = Date.now();

    const body = await overview();

    expect(new Date(body.generatedAt).getTime()).toBeGreaterThanOrEqual(before);
    expect(body.generatedAt).toBe(new Date(body.generatedAt).toISOString());
    expect(body.checks).toEqual(OPERATOR_CHECK_IDS.map((id) => ({
      id, enabled: true, lastRunAt: null, lastOutcome: null, openFindings: 0,
    })));
    expect(body.projects).toEqual([]);
  });

  it('AC-2: one open and one closed finding of a check count as openFindings: 1', async () => {
    await createFinding({ checkId: 'job_silent', openedAt: minute(0) });
    await createFinding({ checkId: 'job_silent', openedAt: minute(0), closedAt: minute(30), closeReason: 'cleared' });

    const body = await overview();

    expect(check(body, 'job_silent')?.openFindings).toBe(1);
    expect(check(body, 'runner_unhealthy')?.openFindings).toBe(0);
  });

  it('AC-3: projects holds only the projects that have a stored finding, by slug', async () => {
    // The world seeds two projects (`web`, `ops`); only `web` gets a stored finding.
    await createFinding({ projectId: world.projectId, projectSlug: 'web', openedAt: minute(0) });

    const body = await overview();

    expect(body.projects).toEqual([{ id: world.projectId, slug: 'web' }]);
  });

  it('AC-4: the findings page answers the open findings only', async () => {
    const open = await createFinding({ openedAt: minute(0) });
    const closed = await createFinding({ openedAt: minute(0), closedAt: minute(10), closeReason: 'cleared' });

    const page = await findings();

    expect(page.records.map((r) => r.id)).toEqual([open.id]);
    expect(page.total).toBe(1);
    expect(record(page, closed.id)).toBeUndefined();
    expect(page.records[0]).toMatchObject({
      checkId: 'runner_unhealthy', severity: 'warning', closeReason: null,
      openedAt: minute(0).toISOString(), lastSeenAt: minute(0).toISOString(),
    });
    expect(page.records[0].closedAt).toBeNull();
  });

  it('AC-5: an error is answered before an older warning, and of two errors the older one first', async () => {
    const oldWarning = await createFinding({ severity: 'warning', openedAt: minute(0) });
    const oldError = await createFinding({ severity: 'error', openedAt: minute(1) });
    const newError = await createFinding({ severity: 'error', openedAt: minute(2) });

    const page = await findings();

    expect(page.records.map((r) => r.id)).toEqual([oldError.id, newError.id, oldWarning.id]);
  });

  it('AC-6: state=closed answers the closed findings only, the one that closed last first', async () => {
    const closedFirst = await createFinding({ openedAt: minute(0), closedAt: minute(10), closeReason: 'cleared' });
    const closedLast = await createFinding({ openedAt: minute(0), closedAt: minute(20), closeReason: 'check_off' });
    const open = await createFinding({ openedAt: minute(0) });

    const page = await findings('?state=closed');

    expect(page.records.map((r) => r.id)).toEqual([closedLast.id, closedFirst.id]);
    expect(page.total).toBe(2);
    expect(record(page, open.id)).toBeUndefined();
    expect(record(page, closedLast.id)).toMatchObject({
      closedAt: minute(20).toISOString(), closeReason: 'check_off',
    });
  });

  it('AC-7: ?projectId answers only the findings of that project', async () => {
    const web = await createFinding({ projectId: world.projectId, projectSlug: 'web', openedAt: minute(0) });
    const ops = await createFinding({ projectId: world.opsProjectId, projectSlug: 'ops', openedAt: minute(1) });

    const page = await findings(`?projectId=${world.projectId}`);

    expect(page.records.map((r) => r.id)).toEqual([web.id]);
    expect(page.total).toBe(1);
    expect(record(page, ops.id)).toBeUndefined();
  });

  it('AC-8: a finding whose project got a new slug answers the new slug as item.projectSlug', async () => {
    const project = await prisma.project.create({ data: { name: 'renamed', slug: 'slug-then', key: 'SLUG' } });
    const created = await createFinding({ projectId: project.id, projectSlug: 'slug-then', openedAt: minute(0) });
    await prisma.project.update({ where: { id: project.id }, data: { slug: 'slug-now' } });

    const page = await findings();

    expect(record(page, created.id)?.item.projectSlug).toBe('slug-now');
    // The stored evidence is untouched: the read replaced the slug, it did not rewrite the row.
    const stored = await prisma.operatorFinding.findUniqueOrThrow({ where: { id: created.id } });
    expect((stored.evidence as { projectSlug: string }).projectSlug).toBe('slug-then');
  });

  it('AC-9: an open finding of a deleted project is missing from the findings page', async () => {
    const gone = await prisma.project.create({ data: { name: 'gone', slug: 'gone', key: 'GONE', deletedAt: new Date() } });
    const alive = await createFinding({ projectId: world.projectId, projectSlug: 'web', openedAt: minute(0) });
    await createFinding({ projectId: gone.id, projectSlug: 'gone', openedAt: minute(1) });

    const page = await findings();

    expect(page.records.map((r) => r.id)).toEqual([alive.id]);
    expect(page.total).toBe(1);
  });

  it('AC-10: a deleted project is missing from projects and its open finding from openFindings', async () => {
    const gone = await prisma.project.create({ data: { name: 'gone-2', slug: 'gone-2', key: 'GONE2', deletedAt: new Date() } });
    await createFinding({ checkId: 'job_silent', projectId: gone.id, projectSlug: 'gone-2', openedAt: minute(0) });
    const alive = await createFinding({ checkId: 'job_silent', projectId: world.projectId, projectSlug: 'web', openedAt: minute(0) });

    const body = await overview();

    expect(body.projects).toEqual([{ id: world.projectId, slug: 'web' }]);
    expect(check(body, 'job_silent')?.openFindings).toBe(1);
    expect((await findings()).records.map((r) => r.id)).toEqual([alive.id]);
  });

  it('AC-11: state=other is refused with 400', async () => {
    await request(server).get(`${FINDINGS}?state=other`).set(asRoot()).expect(400);
    await createFinding({ openedAt: minute(0) });
    await request(server).get(`${FINDINGS}?state=other`).set(asRoot()).expect(400);
  });

  it('AC-12: a finding without a project is listed with a null projectSlug, counted, and left out of a project filter', async () => {
    const orphan = await createFinding({ openedAt: minute(0) });
    const inProject = await createFinding({ projectId: world.projectId, projectSlug: 'web', openedAt: minute(0) });

    const page = await findings();
    const body = await overview();
    const filtered = await findings(`?projectId=${world.projectId}`);

    expect(record(page, orphan.id)?.item.projectSlug).toBeNull();
    expect(check(body, 'runner_unhealthy')?.openFindings).toBe(2);
    expect(filtered.records.map((r) => r.id)).toEqual([inProject.id]);
    expect(record(filtered, orphan.id)).toBeUndefined();
  });

  it('AC-13: a project admin without a global role is refused on both routes', async () => {
    const asProjectAdmin = { Authorization: `Bearer ${projectAdminToken}` };

    await request(server).get(OVERVIEW).set(asProjectAdmin).expect(403);
    await request(server).get(FINDINGS).set(asProjectAdmin).expect(403);
  });

  it('a check that has a row answers its switch, its last run and its outcome', async () => {
    await prisma.operatorCheck.create({
      data: { id: 'job_silent', enabled: false, lastRunAt: minute(5), lastOutcome: 'partial' },
    });

    expect(check(await overview(), 'job_silent')).toEqual({
      id: 'job_silent', enabled: false, lastRunAt: minute(5).toISOString(), lastOutcome: 'partial', openFindings: 0,
    });
  });

  it('a page holds the asked size while the total counts every finding', async () => {
    const oldest = await createFinding({ openedAt: minute(0) });
    const newer = await createFinding({ openedAt: minute(1) });

    const page = await findings('?size=1&current=1');

    expect(page.records.map((r) => r.id)).toEqual([oldest.id]);
    expect(page).toMatchObject({ total: 2, current: 1, size: 1, hasNext: true, hasPrev: false });

    const second = await findings('?size=1&current=2');
    expect(second.records.map((r) => r.id)).toEqual([newer.id]);
  });
});

/**
 * operator-ci-rerun US-003: the stored CI runs and the repositories watched for them, against PostgreSQL.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/ci-runs/ci-run-repository.integration.spec.ts
 */
import { PrismaCiRunRepository } from '../../../../src/fleet/ci-runs/prisma-ci-run.repository';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';
import { createTestPrismaClient } from '../../../helpers/test-prisma';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const T0 = new Date('2027-03-02T12:00:00.000Z');
const minutes = (n: number): Date => new Date(T0.getTime() + n * 60_000);
const INSTALLATION_ID = 77n;

/** The columns a stored run holds at its insert; a row the spec writes directly uses the same shape. */
interface CiRunFixture {
  repoId: string;
  runId: string;
  workflow: string;
  prNumber: number;
  headSha: string;
  url: string;
  timedOutJobs: string[];
  blockedBy: 'failure' | 'cancelled' | null;
  endedAt: Date;
  attempt: number;
  status: string;
  conclusion: string | null;
}

describeIntegration('PrismaCiRunRepository (PG)', () => {
  const prisma = createTestPrismaClient();
  const repository = new PrismaCiRunRepository({ client: prisma } as never);

  let seq = 0;
  const project = (over: Record<string, unknown> = {}) => prisma.project.create({
    data: { name: 'ci-runs', slug: `ci-runs-${++seq}`, key: `CIR${seq}`, ...over },
  });
  const fleetRepo = async (
    projectId: string,
    over: Record<string, unknown> = {},
  ) => prisma.fleetRepo.create({
    data: {
      projectId, provider: 'github', owner: 'acme', name: `web-${++seq}`, defaultBranch: 'main',
      githubInstallationId: INSTALLATION_ID, createdById: 'u1', ...over,
    },
  });
  const newRun = (repoId: string, runId: string, over: Partial<CiRunFixture> = {}): CiRunFixture => ({
    repoId,
    runId,
    workflow: 'CI',
    prNumber: 12,
    headSha: 'abc123',
    url: `https://github.com/acme/web/actions/runs/${runId}`,
    timedOutJobs: ['test'],
    blockedBy: null,
    endedAt: minutes(-20),
    attempt: 1,
    status: 'completed',
    conclusion: 'cancelled',
    ...over,
  });

  beforeAll(async () => {
    await resetDb();
  });

  // Each case writes what it reads: no case may see a repository or a row an earlier case left behind.
  beforeEach(async () => {
    await prisma.fleetCiRun.deleteMany();
    await prisma.fleetRepo.deleteMany();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('AC-8: a second insert of the same repository and run id answers false and leaves one row', async () => {
    const repo = await fleetRepo((await project()).id);
    const row = newRun(repo.id, '1001');

    expect(await repository.insert(row)).toBe(true);
    expect(await repository.insert({ ...row, workflow: 'Lint', prNumber: 99, timedOutJobs: ['lint'] })).toBe(false);

    const rows = await prisma.fleetCiRun.findMany({ where: { repoId: repo.id, runId: '1001' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      repoId: repo.id,
      runId: '1001',
      workflow: 'CI',
      prNumber: 12,
      headSha: 'abc123',
      url: 'https://github.com/acme/web/actions/runs/1001',
      timedOutJobs: ['test'],
      blockedBy: null,
      endedAt: minutes(-20),
      attempt: 1,
      status: 'completed',
      conclusion: 'cancelled',
      rerunRequestedAt: null,
      clearedAt: null,
    });
  });

  it('inserts a run that failed by itself with an empty timedOutJobs list', async () => {
    const repo = await fleetRepo((await project()).id);

    expect(await repository.insert(newRun(repo.id, '1002', {
      timedOutJobs: [], blockedBy: null, conclusion: 'failure',
    }))).toBe(true);

    const row = await prisma.fleetCiRun.findUniqueOrThrow({
      where: { repoId_runId: { repoId: repo.id, runId: '1002' } },
    });
    expect(row.timedOutJobs).toEqual([]);
    expect(row.conclusion).toBe('failure');
  });

  it('inserts the same run id under another repository', async () => {
    const one = await fleetRepo((await project()).id);
    const other = await fleetRepo((await project()).id);

    expect(await repository.insert(newRun(one.id, '2001'))).toBe(true);
    expect(await repository.insert(newRun(other.id, '2001'))).toBe(true);

    expect(await prisma.fleetCiRun.count({ where: { runId: '2001' } })).toBe(2);
  });

  it('AC-9: listWatchedRepos answers a GitHub repository with the switch on, and leaves out the others', async () => {
    const watched = await fleetRepo((await project()).id, {
      ciRerun: true, ciRerunEnabledAt: minutes(-90), ciCheckedAt: minutes(-5),
    });
    await fleetRepo((await project()).id, { ciRerun: false });
    const deletedProject = await project({ deletedAt: minutes(-30) });
    await fleetRepo(deletedProject.id, { ciRerun: true, ciRerunEnabledAt: minutes(-90) });
    // A GitLab repository is never watched, and neither is a GitHub repository without an installation.
    await fleetRepo((await project()).id, { ciRerun: true, provider: 'gitlab', githubInstallationId: null });
    await fleetRepo((await project()).id, { ciRerun: true, githubInstallationId: null });

    const listed = await repository.listWatchedRepos();

    expect(listed).toEqual([{
      id: watched.id,
      projectId: watched.projectId,
      owner: 'acme',
      name: watched.name,
      githubInstallationId: INSTALLATION_ID,
      enabledAt: minutes(-90),
      checkedAt: minutes(-5),
    }]);
  });

  it('listWatchedRepos answers the watched repositories by id', async () => {
    const projectRow = await project();
    const first = await fleetRepo(projectRow.id, { ciRerun: true, ciRerunEnabledAt: minutes(-90) });
    const second = await fleetRepo(projectRow.id, { ciRerun: true, ciRerunEnabledAt: minutes(-60) });

    const listed = await repository.listWatchedRepos();

    expect(listed.map((repo) => repo.id)).toEqual([first.id, second.id].sort());
  });

  it('AC-10: findOpen leaves out a row that clear was called for', async () => {
    const repo = await fleetRepo((await project()).id);
    const open = await prisma.fleetCiRun.create({ data: newRun(repo.id, '3001') });
    const cleared = await prisma.fleetCiRun.create({ data: newRun(repo.id, '3002') });

    await repository.clear([cleared.id], minutes(-1));

    const rows = await repository.findOpen(repo.id);
    expect(rows.map((row) => row.id)).toEqual([open.id]);
    expect(rows[0]).toMatchObject({ runId: '3001', clearedAt: null });
    expect((await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: cleared.id } })).clearedAt)
      .toEqual(minutes(-1));
  });

  it('findOpen answers only the open rows of that repository, oldest end first', async () => {
    const one = await fleetRepo((await project()).id);
    const other = await fleetRepo((await project()).id);
    const later = await prisma.fleetCiRun.create({ data: newRun(one.id, '3003', { endedAt: minutes(-5) }) });
    const earlier = await prisma.fleetCiRun.create({ data: newRun(one.id, '3004', { endedAt: minutes(-40) }) });
    await prisma.fleetCiRun.create({ data: newRun(other.id, '3005', { endedAt: minutes(-30) }) });
    await prisma.fleetCiRun.create({ data: { ...newRun(other.id, '3006'), clearedAt: minutes(-10) } });

    const rows = await repository.findOpen(one.id);

    expect(rows.map((row) => row.id)).toEqual([earlier.id, later.id]);
    expect(rows[0]).toEqual({
      id: earlier.id,
      repoId: one.id,
      runId: '3004',
      workflow: 'CI',
      prNumber: 12,
      headSha: 'abc123',
      url: 'https://github.com/acme/web/actions/runs/3004',
      timedOutJobs: ['test'],
      blockedBy: null,
      endedAt: minutes(-40),
      attempt: 1,
      status: 'completed',
      conclusion: 'cancelled',
      rerunRequestedAt: null,
      clearedAt: null,
      createdAt: earlier.createdAt,
    });
  });

  it('clear leaves a row that is already cleared as it was', async () => {
    const repo = await fleetRepo((await project()).id);
    const row = await prisma.fleetCiRun.create({ data: { ...newRun(repo.id, '3007'), clearedAt: minutes(-30) } });

    await repository.clear([row.id], minutes(-1));

    expect((await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: row.id } })).clearedAt)
      .toEqual(minutes(-30));
  });

  it('AC-11: pruneCleared deletes a row cleared before the date and keeps an open row created before it', async () => {
    const repo = await fleetRepo((await project()).id);
    const clearedOld = await prisma.fleetCiRun.create({ data: newRun(repo.id, '4001') });
    await repository.clear([clearedOld.id], minutes(-45));
    const openOld = await prisma.fleetCiRun.create({ data: newRun(repo.id, '4002') });
    await prisma.fleetCiRun.update({ where: { id: openOld.id }, data: { createdAt: minutes(-90) } });
    const clearedRecent = await prisma.fleetCiRun.create({ data: newRun(repo.id, '4003') });
    await repository.clear([clearedRecent.id], minutes(-5));

    expect(await repository.pruneCleared(minutes(-30))).toBe(1);

    const rows = await prisma.fleetCiRun.findMany({ where: { repoId: repo.id }, orderBy: { runId: 'asc' } });
    expect(rows.map((row) => row.runId)).toEqual(['4002', '4003']);
  });

  it('knownRunIds answers only the supplied ids that already have a row in that repository', async () => {
    const one = await fleetRepo((await project()).id);
    const other = await fleetRepo((await project()).id);
    await prisma.fleetCiRun.create({ data: newRun(one.id, '5001') });
    await prisma.fleetCiRun.create({ data: { ...newRun(one.id, '5002'), clearedAt: minutes(-30) } });
    await prisma.fleetCiRun.create({ data: newRun(other.id, '5003') });

    expect((await repository.knownRunIds(one.id, ['5001', '5002', '5003', '5004'])).sort())
      .toEqual(['5001', '5002']);
    expect(await repository.knownRunIds(one.id, [])).toEqual([]);
  });

  it('updateSeen stores the attempt, status and conclusion of the row and leaves the rest alone', async () => {
    const repo = await fleetRepo((await project()).id);
    const row = await prisma.fleetCiRun.create({ data: { ...newRun(repo.id, '6001'), rerunRequestedAt: minutes(-10) } });

    await repository.updateSeen(row.id, { attempt: 2, status: 'in_progress', conclusion: null });

    const stored = await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: row.id } });
    expect(stored).toMatchObject({
      attempt: 2,
      status: 'in_progress',
      conclusion: null,
      rerunRequestedAt: minutes(-10),
      clearedAt: null,
      timedOutJobs: ['test'],
      endedAt: minutes(-20),
    });
  });

  it('markChecked stamps the checkedAt of that repository only', async () => {
    const one = await fleetRepo((await project()).id, { ciRerun: true, ciRerunEnabledAt: minutes(-90) });
    const other = await fleetRepo((await project()).id, { ciRerun: true, ciRerunEnabledAt: minutes(-90) });

    await repository.markChecked(one.id, minutes(-2));

    expect((await prisma.fleetRepo.findUniqueOrThrow({ where: { id: one.id } })).ciCheckedAt)
      .toEqual(minutes(-2));
    expect((await prisma.fleetRepo.findUniqueOrThrow({ where: { id: other.id } })).ciCheckedAt).toBeNull();
  });
});

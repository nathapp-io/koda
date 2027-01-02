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
  clearedAt: Date | null;
}

describeIntegration('PrismaCiRunRepository (PG)', () => {
  const prisma = createTestPrismaClient();
  const repository = new PrismaCiRunRepository({ client: prisma } as never);

  /** The test client, wrapped so the statements a batched write issues can be counted. */
  const countingClient = (counts: { count: number }): unknown => new Proxy(prisma as unknown as Record<string, unknown>, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value === 'function') {
        const fn = (value as (...args: unknown[]) => unknown).bind(target);
        return (...args: unknown[]) => { counts.count += 1; return fn(...args); };
      }
      if (value !== null && typeof value === 'object') {
        return new Proxy(value as Record<string, unknown>, {
          get(delegate, member): unknown {
            const found = Reflect.get(delegate, member, delegate);
            if (typeof found !== 'function') return found;
            return (...args: unknown[]) => {
              counts.count += 1;
              return (found as (...a: unknown[]) => unknown).apply(delegate, args);
            };
          },
        });
      }
      return value;
    },
  });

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
    clearedAt: null,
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

    const listed = await repository.listWatchedRepos({ afterId: null, take: 10 });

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

  it('listWatchedRepos answers the watched repositories by id, one bounded page at a time', async () => {
    const projectRow = await project();
    const first = await fleetRepo(projectRow.id, { ciRerun: true, ciRerunEnabledAt: minutes(-90) });
    const second = await fleetRepo(projectRow.id, { ciRerun: true, ciRerunEnabledAt: minutes(-60) });
    const third = await fleetRepo(projectRow.id, { ciRerun: true, ciRerunEnabledAt: minutes(-30) });
    const ids = [first.id, second.id, third.id].sort();

    const page = await repository.listWatchedRepos({ afterId: null, take: 2 });

    expect(page.map((repo) => repo.id)).toEqual(ids.slice(0, 2));
    const next = await repository.listWatchedRepos({ afterId: page[page.length - 1].id, take: 2 });
    expect(next.map((repo) => repo.id)).toEqual(ids.slice(2));
  });

  it('staleWatchedRepoExists answers whether a watched repository of the scope is behind, and only of that project', async () => {
    const mine = await project();
    const theirs = await project();
    await fleetRepo(mine.id, { ciRerun: true, ciRerunEnabledAt: minutes(-90), ciCheckedAt: minutes(-5) });
    // The other project has its own watched repository, looked at just now.
    await fleetRepo(theirs.id, { ciRerun: true, ciRerunEnabledAt: minutes(-90), ciCheckedAt: minutes(-5) });

    expect(await repository.staleWatchedRepoExists(mine.id, minutes(-20))).toBe(false);
    expect(await repository.staleWatchedRepoExists(null, minutes(-20))).toBe(false);

    // Only my project's repository fell behind.
    await prisma.fleetRepo.updateMany({ where: { projectId: mine.id }, data: { ciCheckedAt: minutes(-40) } });

    expect(await repository.staleWatchedRepoExists(mine.id, minutes(-20))).toBe(true);
    expect(await repository.staleWatchedRepoExists(null, minutes(-20))).toBe(true);
    expect(await repository.staleWatchedRepoExists(theirs.id, minutes(-20))).toBe(false);
  });

  it('staleWatchedRepoExists counts a repository never checked from the moment its switch was turned on', async () => {
    const mine = await project();
    const row = await fleetRepo(mine.id, {
      ciRerun: true, ciRerunEnabledAt: minutes(-40), ciCheckedAt: null,
    });

    expect(await repository.staleWatchedRepoExists(mine.id, minutes(-20))).toBe(true);
    await prisma.fleetRepo.update({ where: { id: row.id }, data: { ciRerunEnabledAt: minutes(-5) } });
    expect(await repository.staleWatchedRepoExists(mine.id, minutes(-20))).toBe(false);
  });

  it('lockWatchedRepo answers a watched repository and nothing for one that is not watched any more', async () => {
    const watched = await fleetRepo((await project()).id, { ciRerun: true, ciRerunEnabledAt: minutes(-90) });
    const off = await fleetRepo((await project()).id, { ciRerun: false });
    const deleted = await project({ deletedAt: minutes(-30) });
    const ofDeleted = await fleetRepo(deleted.id, { ciRerun: true, ciRerunEnabledAt: minutes(-90) });

    expect(await repository.lockWatchedRepo(watched.id)).toMatchObject({
      id: watched.id, enabledAt: minutes(-90), githubInstallationId: INSTALLATION_ID,
    });
    expect(await repository.lockWatchedRepo(off.id)).toBeNull();
    expect(await repository.lockWatchedRepo(ofDeleted.id)).toBeNull();
    expect(await repository.lockWatchedRepo('missing-repo')).toBeNull();
  });

  it('AC-10: findOpen leaves out a row that clear was called for', async () => {
    const repo = await fleetRepo((await project()).id);
    const open = await prisma.fleetCiRun.create({ data: newRun(repo.id, '3001') });
    const cleared = await prisma.fleetCiRun.create({ data: newRun(repo.id, '3002') });

    await repository.clear([cleared.id], minutes(-1));

    const rows = await repository.findOpen(repo.id, { after: null, take: 10 });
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

    const rows = await repository.findOpen(one.id, { after: null, take: 10 });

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

  it('B6: insertMany inserts a batch in bounded statements and skips a run that already has a row', async () => {
    const repo = await fleetRepo((await project()).id);
    await prisma.fleetCiRun.create({ data: newRun(repo.id, '7000') });
    const statements = { count: 0 };
    const counting = new PrismaCiRunRepository({ client: countingClient(statements) } as never);
    const rows = Array.from({ length: 450 }, (_, i) => newRun(repo.id, `7${String(i + 100)}`));

    await counting.insertMany([...rows, newRun(repo.id, '7000')]);

    // 451 rows of two statements (the chunk is 200 rows), never one per row.
    expect(statements.count).toBe(3);
    expect(await prisma.fleetCiRun.count({ where: { repoId: repo.id } })).toBe(451);
  });

  it('B6: updateSeenMany stores a batch in bounded statements and leaves the rows it does not name alone', async () => {
    const repo = await fleetRepo((await project()).id);
    const rows = await Promise.all(Array.from({ length: 250 }, (_, i) =>
      prisma.fleetCiRun.create({ data: newRun(repo.id, `8${String(i)}`) })));
    const statements = { count: 0 };
    const counting = new PrismaCiRunRepository({ client: countingClient(statements) } as never);

    await counting.updateSeenMany([
      ...rows.slice(0, 240).map((row) => ({ id: row.id, attempt: 2, status: 'in_progress', conclusion: null })),
      ...rows.slice(240).map((row) => ({ id: row.id, attempt: 2, status: 'completed', conclusion: 'success' })),
    ]);

    // Two patches, two chunks of the larger one: three statements for 250 rows.
    expect(statements.count).toBe(3);
    expect(await prisma.fleetCiRun.count({ where: { repoId: repo.id, status: 'in_progress' } })).toBe(240);
    expect(await prisma.fleetCiRun.count({
      where: { repoId: repo.id, status: 'completed', conclusion: 'success', attempt: 2 },
    })).toBe(10);
  });

  it('findOpen pages through every open row once, without repeating or skipping one', async () => {
    const repo = await fleetRepo((await project()).id);
    await prisma.fleetCiRun.createMany({
      data: Array.from({ length: 120 }, (_, i) => ({
        ...newRun(repo.id, `9${String(i)}`),
        // Half of the rows share an end time: the id decides the order within it.
        endedAt: minutes(-30 + (i % 2)),
      })),
    });

    const seen: string[] = [];
    let after: { endedAt: Date; id: string } | null = null;
    for (;;) {
      const page = await repository.findOpen(repo.id, { after, take: 50 });
      seen.push(...page.map((row) => row.id));
      if (page.length < 50) break;
      const last = page[page.length - 1];
      after = { endedAt: last.endedAt, id: last.id };
    }

    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
  });
});

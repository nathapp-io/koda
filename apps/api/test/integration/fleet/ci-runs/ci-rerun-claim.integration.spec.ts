/**
 * operator-ci-rerun US-007: the claim of a CI rerun against PostgreSQL. The claim is called the way its
 * caller calls it, inside a transaction, so the row lock and the write are the ones of that transaction.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/ci-runs/ci-rerun-claim.integration.spec.ts
 */
import type { CiRerunRow, ICiRunRepository } from '../../../../src/fleet/ci-runs/ci-run.domain';
import { CiRerunService } from '../../../../src/fleet/ci-runs/ci-rerun.service';
import { PrismaCiRunRepository } from '../../../../src/fleet/ci-runs/prisma-ci-run.repository';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';
import { createTestPrismaClient } from '../../../helpers/test-prisma';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const T0 = new Date('2027-03-02T12:00:00.000Z');
const minutes = (n: number): Date => new Date(T0.getTime() + n * 60_000);
const INSTALLATION_ID = 77n;

/** The columns a stored run holds; a row the spec writes directly uses the same shape. */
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
  rerunRequestedAt: Date | null;
  clearedAt: Date | null;
}

describeIntegration('CiRerunService claim (PG)', () => {
  const prisma = createTestPrismaClient();

  let seq = 0;
  const project = () => prisma.project.create({
    data: { name: 'ci-rerun', slug: `ci-rerun-${++seq}`, key: `CRR${seq}` },
  });
  const fleetRepo = async (over: Record<string, unknown> = {}) => prisma.fleetRepo.create({
    data: {
      projectId: (await project()).id, provider: 'github', owner: 'acme', name: `web-${++seq}`,
      defaultBranch: 'main', githubInstallationId: INSTALLATION_ID, createdById: 'u1',
      ciRerun: true, ciRerunEnabledAt: minutes(-90), ...over,
    },
  });
  const newRun = (repoId: string, over: Partial<CiRunFixture> = {}): CiRunFixture => ({
    repoId,
    runId: String(++seq),
    workflow: 'CI',
    prNumber: 12,
    headSha: 'abc123',
    url: `https://github.com/acme/web/actions/runs/${seq}`,
    timedOutJobs: ['test'],
    blockedBy: null,
    endedAt: minutes(-20),
    attempt: 1,
    status: 'completed',
    conclusion: 'cancelled',
    rerunRequestedAt: null,
    clearedAt: null,
    ...over,
  });

  /**
   * The claim as its caller makes it: inside a transaction it holds. The repository is built on that
   * transaction's client, so the row lock and the write are the transaction's own.
   */
  const claim = (id: string, now: Date): Promise<boolean> => prisma.$transaction(async (tx) => {
    const service = new CiRerunService(
      new PrismaCiRunRepository({ client: tx } as never) as ICiRunRepository,
      {} as never,
      {} as never,
    );
    return service.claim(id, now);
  });

  const storedRerunRequestedAt = async (id: string): Promise<Date | null> =>
    (await prisma.fleetCiRun.findUniqueOrThrow({ where: { id } })).rerunRequestedAt;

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

  it('AC-7: claim answers true and stores rerunRequestedAt for a timed-out row at attempt 1', async () => {
    const row = await prisma.fleetCiRun.create({ data: newRun((await fleetRepo()).id) });

    await expect(claim(row.id, T0)).resolves.toBe(true);

    const stored = await prisma.fleetCiRun.findUniqueOrThrow({ where: { id: row.id } });
    expect(stored.rerunRequestedAt).toEqual(T0);
    expect(stored).toMatchObject({
      runId: row.runId,
      timedOutJobs: ['test'],
      blockedBy: null,
      attempt: 1,
      clearedAt: null,
    });
  });

  it('AC-8: a second claim of the row answers false and keeps the first moment', async () => {
    const row = await prisma.fleetCiRun.create({ data: newRun((await fleetRepo()).id) });

    await expect(claim(row.id, T0)).resolves.toBe(true);
    await expect(claim(row.id, minutes(5))).resolves.toBe(false);

    expect(await storedRerunRequestedAt(row.id)).toEqual(T0);
  });

  it.each<[string, Partial<CiRunFixture>]>([
    ['a row with blockedBy failure', { blockedBy: 'failure' }],
    ['a row with blockedBy cancelled', { blockedBy: 'cancelled' }],
    ['a row with an empty timedOutJobs', { timedOutJobs: [] }],
    ['a row at attempt 2', { attempt: 2 }],
  ])('AC-9: claim answers false for %s', async (_case, over) => {
    const repo = await fleetRepo();
    const row = await prisma.fleetCiRun.create({ data: newRun(repo.id, over) });

    await expect(claim(row.id, T0)).resolves.toBe(false);

    expect(await storedRerunRequestedAt(row.id)).toBeNull();
  });

  it('AC-10: claim answers false for a cleared row', async () => {
    const row = await prisma.fleetCiRun.create({ data: { ...newRun((await fleetRepo()).id), clearedAt: minutes(-5) } });

    await expect(claim(row.id, T0)).resolves.toBe(false);

    expect(await storedRerunRequestedAt(row.id)).toBeNull();
  });

  it('AC-11: claim answers false and leaves rerunRequestedAt empty when the repository has the switch off', async () => {
    const repo = await fleetRepo({ ciRerun: false, ciRerunEnabledAt: null });
    const row = await prisma.fleetCiRun.create({ data: newRun(repo.id) });

    await expect(claim(row.id, T0)).resolves.toBe(false);

    expect(await storedRerunRequestedAt(row.id)).toBeNull();
  });

  it('claim answers false for a row that does not exist', async () => {
    await expect(claim('missing-row', T0)).resolves.toBe(false);
  });

  it('B3: claim answers false when the repository was disabled after prepare', async () => {
    const repo = await fleetRepo();
    const row = await prisma.fleetCiRun.create({ data: newRun(repo.id) });
    await prisma.fleetRepo.update({
      where: { id: repo.id }, data: { ciRerun: false, ciRerunEnabledAt: null, ciCheckedAt: null },
    });

    await expect(claim(row.id, T0)).resolves.toBe(false);
    expect(await storedRerunRequestedAt(row.id)).toBeNull();
  });

  it('B3: claim answers false for a run that ended before the repository was turned on again', async () => {
    // Off and on again between prepare and claim: the enablement moment moved past the run's end.
    const repo = await fleetRepo({ ciRerun: true, ciRerunEnabledAt: minutes(-10) });
    const row = await prisma.fleetCiRun.create({ data: newRun(repo.id, { endedAt: minutes(-30) }) });

    await expect(claim(row.id, T0)).resolves.toBe(false);
    expect(await storedRerunRequestedAt(row.id)).toBeNull();
  });

  it('B3: claim answers false for a row of a deleted project', async () => {
    const project = await prisma.project.create({
      data: { name: 'ci-rerun-deleted', slug: `ci-rerun-deleted-${++seq}`, key: `CRD${seq}`, deletedAt: minutes(-5) },
    });
    const repo = await prisma.fleetRepo.create({
      data: {
        projectId: project.id, provider: 'github', owner: 'acme', name: `web-${++seq}`, defaultBranch: 'main',
        githubInstallationId: INSTALLATION_ID, createdById: 'u1', ciRerun: true, ciRerunEnabledAt: minutes(-90),
      },
    });
    const row = await prisma.fleetCiRun.create({ data: newRun(repo.id) });

    await expect(claim(row.id, T0)).resolves.toBe(false);
    expect(await storedRerunRequestedAt(row.id)).toBeNull();
  });

  it('B3: a disable waits for the claim it would otherwise land under', async () => {
    const repo = await fleetRepo();
    const row = await prisma.fleetCiRun.create({ data: newRun(repo.id) });

    let entered!: () => void;
    const reachedMark = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });

    // The claim holds its transaction open after locking the repository and the row, exactly as a claim
    // that is still writing does; the disable is issued while it is paused there.
    const claiming = prisma.$transaction(async (tx) => {
      const repository = new PrismaCiRunRepository({ client: tx } as never);
      const paused = {
        lockRerunRow: (id: string) => repository.lockRerunRow(id),
        markRerunRequested: async (id: string, now: Date): Promise<void> => {
          entered();
          await gate;
          await repository.markRerunRequested(id, now);
        },
      };
      const service = new CiRerunService(paused as unknown as ICiRunRepository, {} as never, {} as never);
      return service.claim(row.id, T0);
    });

    await reachedMark;
    const disable = prisma.fleetRepo.update({
      where: { id: repo.id }, data: { ciRerun: false, ciRerunEnabledAt: null, ciCheckedAt: null },
    });
    const early = await Promise.race([
      disable.then(() => 'committed'),
      new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 250)),
    ]);
    expect(early).toBe('waiting');

    release();
    await expect(claiming).resolves.toBe(true);
    await disable;

    expect(await storedRerunRequestedAt(row.id)).toEqual(T0);
    expect((await prisma.fleetRepo.findUniqueOrThrow({ where: { id: repo.id } })).ciRerun).toBe(false);
  });

  it('the locked row answers the repository data the rerun needs', async () => {
    const repo = await fleetRepo();
    const row = await prisma.fleetCiRun.create({ data: newRun(repo.id) });

    const locked = await prisma.$transaction(async (tx) => {
      const repository = new PrismaCiRunRepository({ client: tx } as never);
      return repository.lockRerunRow(row.id);
    });

    expect(locked).toEqual({
      id: row.id,
      projectId: repo.projectId,
      owner: 'acme',
      name: repo.name,
      githubInstallationId: INSTALLATION_ID,
      ciRerun: true,
      ciRerunEnabledAt: minutes(-90),
      projectDeleted: false,
      runId: row.runId,
      workflow: 'CI',
      prNumber: 12,
      headSha: 'abc123',
      url: row.url,
      timedOutJobs: ['test'],
      blockedBy: null,
      attempt: 1,
      endedAt: minutes(-20),
      rerunRequestedAt: null,
      clearedAt: null,
    } satisfies CiRerunRow);
  });

  it('findRerunRow answers the same row without locking it', async () => {
    const repo = await fleetRepo();
    const row = await prisma.fleetCiRun.create({ data: newRun(repo.id) });
    const repository = new PrismaCiRunRepository({ client: prisma } as never);

    await expect(repository.findRerunRow(row.id)).resolves.toEqual(await repository.lockRerunRow(row.id));
    await expect(repository.findRerunRow('missing-row')).resolves.toBeNull();
  });
});

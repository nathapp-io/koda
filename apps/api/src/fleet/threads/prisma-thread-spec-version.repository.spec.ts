import { Logger } from '@nestjs/common';
import { PrismaThreadSpecVersionRepository } from './prisma-thread-spec-version.repository';

/**
 * thread-spec-panel-flow US-003 / branch fix B6: the version list walks the whole history through descending keyset
 * pages with no fixed page cap. These cases pin that a history past the old 500-page bound is still answered whole,
 * and that a cursor that stops moving strictly down ends the walk instead of looping.
 */

interface FindManyArgs {
  where: { worktreeId: string; version?: { lt: number } };
  orderBy: { version: 'desc' };
  take: number;
  select: Record<string, boolean>;
}

function repositoryWith(findMany: (args: FindManyArgs) => Promise<Array<{ version: number; sha256: string; bytes: number; createdAt: Date }>>) {
  const tx = { run: vi.fn((fn: () => Promise<unknown>) => fn()), getClient: vi.fn(), isInTransaction: vi.fn(() => false) };
  const spy = vi.fn(findMany);
  const prisma = { client: { threadSpecVersion: { findMany: spy } } };
  return { repo: new PrismaThreadSpecVersionRepository(tx as never, prisma as never), findMany: spy };
}

describe('PrismaThreadSpecVersionRepository.listVersions (US-003, branch fix B6)', () => {
  it('answers a history of 100 050 versions whole, newest first, with no fixed page cap', async () => {
    const total = 100_050;
    const { repo, findMany } = repositoryWith(async (args) => {
      const start = args.where.version === undefined ? total : Math.min(args.where.version.lt - 1, total);
      const rows: Array<{ version: number; sha256: string; bytes: number; createdAt: Date }> = [];
      for (let version = start; version > 0 && rows.length < args.take; version -= 1) {
        rows.push({ version, sha256: `sha-${version}`, bytes: version, createdAt: new Date(version * 1000) });
      }
      return rows;
    });

    const versions = await repo.listVersions('w1');

    expect(versions).toHaveLength(total);
    expect(versions[0]).toMatchObject({ version: total, sha256: `sha-${total}` });
    expect(versions[versions.length - 1]).toMatchObject({ version: 1, sha256: 'sha-1' });
    // 100 050 rows is 500 full pages of 200 plus one short page — a fixed 500-page cap would have lost the last 50.
    expect(findMany).toHaveBeenCalledTimes(501);
    expect(versions.map((row) => row.version).every((version, index) => index === 0 || version === versions[index - 1].version - 1)).toBe(true);
  });

  it('stops and logs when a page does not move the cursor strictly below the previous bound', async () => {
    const page = Array.from({ length: 200 }, (_, index) => ({
      version: 1000 - index, sha256: `sha-${1000 - index}`, bytes: 1, createdAt: new Date(0),
    }));
    const { repo, findMany } = repositoryWith(async () => page);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    warn.mockClear();

    const versions = await repo.listVersions('w1');

    expect(findMany).toHaveBeenCalledTimes(2);
    expect(versions).toHaveLength(400);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cursor did not advance'));
    warn.mockRestore();
  });
});

/**
 * worktree-cleanup US-005: the retention delete the upload route runs after storing a draft. The cutoff is the
 * (keep+1)-th newest version, so everything at or below it is outside the retained window; of those rows exactly one
 * is spared — the newest row carrying the published spec's hash, which is the published version (fix round 1: not
 * every old row that happens to share that hash, or retention would exceed keep+1 rows).
 */
interface PruneFindArgs {
  where: { worktreeId: string; sha256?: string; version?: { lte: number } };
}
interface PruneDeleteArgs {
  where: { worktreeId: string; version: { lte: number; not?: number } };
}

function repositoryForPrune(over: { cutoff?: { version: number } | null; published?: { version: number } | null } = {}) {
  const cutoff = over.cutoff === undefined ? { version: 12 } : over.cutoff;
  const published = over.published === undefined ? { version: 3 } : over.published;
  const tx = { run: vi.fn((fn: () => Promise<unknown>) => fn()), getClient: vi.fn(), isInTransaction: vi.fn(() => false) };
  // The cutoff read filters on the worktree alone; the published-version read adds the published hash to its filter.
  const findFirst = vi.fn(async (args: PruneFindArgs) => (args.where.sha256 === undefined ? cutoff : published));
  const deleteMany = vi.fn(async (_args: PruneDeleteArgs) => ({ count: 3 }));
  const prisma = { client: { threadSpecVersion: { findFirst, deleteMany } } };
  return { repo: new PrismaThreadSpecVersionRepository(tx as never, prisma as never), findFirst, deleteMany };
}

describe('PrismaThreadSpecVersionRepository.pruneVersions (US-005)', () => {
  it('deletes the drafts below the newest keep versions, except the one published version', async () => {
    const { repo, findFirst, deleteMany } = repositoryForPrune({ cutoff: { version: 12 }, published: { version: 3 } });

    await expect(repo.pruneVersions('w1', 50, 'pub')).resolves.toBe(3);

    expect(findFirst.mock.calls).toEqual([
      [{ where: { worktreeId: 'w1' }, orderBy: { version: 'desc' }, skip: 50, take: 1, select: { version: true } }],
      [{ where: { worktreeId: 'w1', sha256: 'pub', version: { lte: 12 } }, orderBy: { version: 'desc' }, take: 1, select: { version: true } }],
    ]);
    expect(deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { worktreeId: 'w1', version: { lte: 12, not: 3 } },
    });
  });

  it('deletes every draft at or below the cutoff when none of them carries the published hash', async () => {
    const { repo, deleteMany } = repositoryForPrune({ cutoff: { version: 12 }, published: null });

    await expect(repo.pruneVersions('w1', 50, 'pub')).resolves.toBe(3);

    expect(deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { worktreeId: 'w1', version: { lte: 12 } } });
  });

  it('reads no published version and spares nothing when nothing has been published yet', async () => {
    const { repo, findFirst, deleteMany } = repositoryForPrune({ cutoff: { version: 12 } });

    await repo.pruneVersions('w1', 50, null);

    expect(findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { worktreeId: 'w1' }, orderBy: { version: 'desc' }, skip: 50, take: 1, select: { version: true },
    });
    expect(deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { worktreeId: 'w1', version: { lte: 12 } } });
  });

  it('deletes nothing when the worktree holds no more than the retained versions', async () => {
    const { repo, findFirst, deleteMany } = repositoryForPrune({ cutoff: null });

    await expect(repo.pruneVersions('w1', 50, 'pub')).resolves.toBe(0);

    expect(findFirst).toHaveBeenCalledOnce();
    expect(deleteMany).not.toHaveBeenCalled();
  });
});

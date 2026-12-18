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

import type { PrismaService } from '@nathapp/nestjs-prisma';
import { mockPrismaService } from './global-stubs.module';

type Delegates = { client: Record<string, Record<string, () => Promise<unknown>>> };

/**
 * Unit specs share a module cache per worker (`unit-shared`), so these stubs outlive the file that imports them,
 * and an earlier file's `vi.resetAllMocks()` reaches them. A stub's default answer must survive that reset, or a
 * later module spec's `onModuleInit` reads `undefined` (VcsPollingService: "reading 'map'").
 */
describe('GlobalStubsModule stubs survive vi.resetAllMocks()', () => {
  it.each([
    ['project.findMany', 'project', 'findMany', []],
    ['projectMember.findUnique', 'projectMember', 'findUnique', null],
    ['vcsConnection.findMany', 'vcsConnection', 'findMany', []],
  ])('%s keeps its default answer', async (_name, model, method, expected) => {
    vi.resetAllMocks();
    const delegates = mockPrismaService as unknown as PrismaService & Delegates;
    await expect(delegates.client[model]![method]!()).resolves.toEqual(expected);
  });
});

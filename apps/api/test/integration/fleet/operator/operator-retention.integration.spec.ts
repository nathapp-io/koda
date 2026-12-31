import { OperatorRetentionProcessor } from '../../../../src/fleet/operator/operator-retention.processor';
import { PrismaOperatorActionRepository } from '../../../../src/fleet/operator/prisma-operator-action.repository';
import { PrismaOperatorRepository } from '../../../../src/fleet/operator/prisma-operator.repository';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';
import { createTestPrismaClient } from '../../../helpers/test-prisma';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const NOW = new Date('2027-04-01T04:40:00.000Z');

describeIntegration('OperatorRetentionProcessor (PG)', () => {
  const prisma = createTestPrismaClient();
  const repo = new PrismaOperatorRepository({ client: prisma } as never);
  const actionRepo = new PrismaOperatorActionRepository({ client: prisma } as never);
  const audit = { audited: async <T>(work: () => Promise<T>, entries: (result: T) => unknown[]) => {
    const result = await work();
    return { result, entries: entries(result) };
  } };
  const processor = new OperatorRetentionProcessor(repo, audit as never, actionRepo);

  beforeAll(async () => resetDb());
  beforeEach(async () => {
    await prisma.operatorFinding.deleteMany();
    await prisma.operatorAction.deleteMany();
  });
  afterAll(async () => prisma.$disconnect());

  async function finding(key: string, over: { openedAt?: Date; closedAt?: Date | null } = {}) {
    const openedAt = over.openedAt ?? new Date('2027-03-01T00:00:00.000Z');
    return prisma.operatorFinding.create({ data: {
      checkId: 'runner_unhealthy', key, severity: 'warning', evidence: {}, openedAt,
      lastSeenAt: openedAt, closedAt: over.closedAt ?? null,
      ...(over.closedAt ? { closeReason: 'cleared' } : {}),
    } });
  }

  it('AC-1: deletes a finding closed 31 days ago and keeps one closed 29 days ago', async () => {
    const old = await finding('runner_unhealthy:old', { closedAt: new Date(NOW.getTime() - 31 * 86_400_000) });
    const recent = await finding('runner_unhealthy:recent', { closedAt: new Date(NOW.getTime() - 29 * 86_400_000) });

    await processor.purge(NOW);

    expect(await prisma.operatorFinding.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await prisma.operatorFinding.findUnique({ where: { id: recent.id } })).not.toBeNull();
  });

  it('AC-2: keeps an open finding whose openedAt is 90 days ago', async () => {
    const open = await finding('runner_unhealthy:open', { openedAt: new Date(NOW.getTime() - 90 * 86_400_000) });

    await processor.purge(NOW);

    expect(await prisma.operatorFinding.findUnique({ where: { id: open.id } })).not.toBeNull();
  });
});

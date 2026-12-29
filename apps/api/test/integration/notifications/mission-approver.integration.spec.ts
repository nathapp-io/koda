import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { createTestPrismaClient } from '../../helpers/test-prisma';
import { FleetNotificationReader } from '../../../src/notifications/fleet/fleet-notification.reader';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
describeIntegration('FleetNotificationReader.approverOf (Postgres)', () => {
  const prisma = createTestPrismaClient();
  const reader = new FleetNotificationReader({ client: prisma } as never);
  beforeAll(async () => {
    await resetDb();
    const data = { permissionKey: 'fleet.mission.start', actorType: 'USER', actorId: 'creator', origin: 'rest', correlationId: 'c1', input: {}, inputHash: 'hash', requiredMode: 'approval', onTimeout: 'reject', approverMustHoldAction: false, requireDistinctApprover: false, expiresAt: new Date(Date.now() + 60_000) };
    await prisma.approvalRequest.create({ data: { ...data, id: 'approved-user', approverType: 'USER', approverId: 'approver-1' } });
    await prisma.approvalRequest.create({ data: { ...data, id: 'undecided', correlationId: 'c2' } });
  });
  afterAll(async () => { await prisma.$disconnect(); });
  it('AC-14: returns user approver and null when undecided', async () => {
    expect(await reader.approverOf('approved-user')).toBe('approver-1');
    expect(await reader.approverOf('undecided')).toBeNull();
  });
});

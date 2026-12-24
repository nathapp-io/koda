import { beforeEach, describe, expect, it, vi } from 'vitest';
import { currentBookkeepingReason } from '../../action-context/audit-coverage';
import type { BookkeepingReason } from '../../action-context/audit-coverage.reasons';
import { SYSTEM_WRITER_METADATA } from '../../permissions/system-writer.decorator';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import type { FleetPrCommandRecord, InsertPrCommand } from './domain/fleet-pr-command.domain';
import type { PrCommandDelivery } from './pr-command';
import { PrCommandService } from './pr-command.service';

const repoRecord = (over: Partial<FleetRepoRecord> = {}): FleetRepoRecord => ({
  id: 'r1', projectId: 'p1', provider: 'github', owner: 'o', name: 'n', defaultBranch: 'main',
  githubInstallationId: 1n, createdById: 'creator', createdAt: new Date(0),
  autoReview: false, autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000',
  autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null,
  commentCommands: true, commentCommandsEnabledById: 'u1', commentCommandsEnabledByType: 'USER',
  commentCommandsEnabledAt: new Date(0),
  ...over,
});

const delivery = (over: Partial<PrCommandDelivery> = {}): PrCommandDelivery => ({
  repoId: 'r1', prNumber: 7, commentId: '991', body: '/koda fix', authorLogin: 'alice', authorIsBot: false, ...over,
});

const commandRow = (over: Partial<FleetPrCommandRecord> = {}): FleetPrCommandRecord => ({
  id: 'cmd-1', repoId: 'r1', prNumber: 7, commentId: '991', command: 'fix', authorLogin: 'alice',
  outcome: null, jobId: null, createdAt: new Date(0), ...over,
});

/**
 * The service over stub collaborators. `insertCommand` records the bookkeeping reason that was active
 * when it ran, which is how AC-8 sees the ledger write through the real `bookkeeping()` wrapper.
 */
function make(options: { repo?: FleetRepoRecord | null } = {}) {
  const reasons: (BookkeepingReason | undefined)[] = [];
  const insertCommand = vi.fn(async (_command: InsertPrCommand) => {
    reasons.push(currentBookkeepingReason());
    return commandRow() as FleetPrCommandRecord | null;
  });
  const findCommentCommandRepo = vi.fn(async (_repoId: string) =>
    options.repo === undefined ? repoRecord() : options.repo,
  );
  const service = new PrCommandService(
    { insertCommand, settle: vi.fn() } as never,
    { findCommentCommandRepo } as never,
    // US-006: the ordered checks `process` runs. `accept` never touches them, so they stay bare stubs here
    // and their behaviour is `pr-command-process.spec.ts`'s subject.
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { service, insertCommand, findCommentCommandRepo, reasons };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('PrCommandService.accept', () => {
  it('AC-1: a body that is no command is ignored and writes nothing', async () => {
    const { service, insertCommand, findCommentCommandRepo } = make();

    await expect(service.accept(delivery({ body: '/koda review now' }))).resolves.toBeNull();
    expect(findCommentCommandRepo).not.toHaveBeenCalled();
    expect(insertCommand).not.toHaveBeenCalled();
  });

  it('AC-2: a bot comment is ignored and writes nothing', async () => {
    const { service, insertCommand, findCommentCommandRepo } = make();

    await expect(service.accept(delivery({ authorIsBot: true }))).resolves.toBeNull();
    expect(findCommentCommandRepo).not.toHaveBeenCalled();
    expect(insertCommand).not.toHaveBeenCalled();
  });

  it('AC-3: a repo that is gone or has the switch off is ignored and writes nothing', async () => {
    const { service, insertCommand, findCommentCommandRepo } = make({ repo: null });

    await expect(service.accept(delivery())).resolves.toBeNull();
    expect(findCommentCommandRepo).toHaveBeenCalledExactlyOnceWith('r1');
    expect(insertCommand).not.toHaveBeenCalled();
  });

  it('AC-4: /koda fix on an enabled repo is written to the ledger', async () => {
    const { service, insertCommand } = make();

    await service.accept(delivery());

    expect(insertCommand).toHaveBeenCalledExactlyOnceWith({
      repoId: 'r1', prNumber: 7, commentId: '991', command: 'fix', authorLogin: 'alice',
    });
  });

  it('AC-5: an accepted command carries the inserted row id', async () => {
    const { service } = make();
    const message = delivery();

    await expect(service.accept(message)).resolves.toEqual({
      delivery: message, command: 'fix', commandId: 'cmd-1',
    });
  });

  it('AC-6: a redelivery (the ledger refuses the row) is not accepted', async () => {
    const { service, insertCommand } = make();
    insertCommand.mockResolvedValue(null);

    await expect(service.accept(delivery())).resolves.toBeNull();
  });

  it('AC-7: a database error propagates, so the webhook can answer 5xx', async () => {
    const { service, insertCommand } = make();
    const failure = new Error('connection reset');
    insertCommand.mockRejectedValue(failure);

    await expect(service.accept(delivery())).rejects.toBe(failure);
  });

  it('AC-8: the ledger write is bookkeeping under fleet.pr-command-bookkeeping', async () => {
    const { service, reasons } = make();

    await service.accept(delivery());

    expect(reasons).toEqual(['fleet.pr-command-bookkeeping']);
  });
});

describe('PrCommandService system writer', () => {
  it('AC-9: carries the system.pr-command.dispatch metadata', () => {
    expect(Reflect.getMetadata(SYSTEM_WRITER_METADATA, PrCommandService)).toBe('system.pr-command.dispatch');
  });
});

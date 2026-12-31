import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import type { AuditRecordInput } from '../../audit/audit-recorder.service';
import { OperatorRetentionProcessor } from './operator-retention.processor';

const NOW = new Date('2027-04-01T04:40:00.000Z');

function setup() {
  const repo = { purgeClosed: vi.fn(async () => 0) };
  const actions = { purgeFinished: vi.fn(async () => 0) };
  const audit = { audited: vi.fn(async <T>(work: () => Promise<T>, entries: (result: T) => AuditRecordInput[]) => {
    const result = await work();
    for (const entry of entries(result)) await audit.record(entry);
    return result;
  }), record: vi.fn(async (_entry: AuditRecordInput) => undefined) };
  const processor = new OperatorRetentionProcessor(repo as never, audit as never, actions as never);
  return { processor, repo, actions, audit };
}

describe('OperatorRetentionProcessor', () => {
  afterEach(() => vi.restoreAllMocks());

  it('AC-3: records one system retention audit entry for deleted findings', async () => {
    const { processor, repo, audit } = setup();
    repo.purgeClosed.mockResolvedValue(2);

    await processor.purge(NOW);

    expect(repo.purgeClosed).toHaveBeenCalledWith(new Date(NOW.getTime() - 30 * 86_400_000));
    // One recorded entry: the findings purge records its own, the action purge has nothing to record.
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'system.operator.retention', resourceType: 'operator-finding', resourceId: 'all',
      summary: 'purged 2 closed findings', projectId: null,
    }));
  });

  it('AC-4: records no audit entry when no findings were deleted', async () => {
    const { processor, audit } = setup();

    await processor.purge(NOW);

    expect(audit.record).not.toHaveBeenCalled();
  });

  it('AC-5: a failed scheduled purge resolves and logs the error', async () => {
    const { processor, repo } = setup();
    repo.purgeClosed.mockRejectedValue(new Error('db down'));
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await expect(processor.scheduledPurge()).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(expect.stringContaining('db down'));
  });

  it('AC-12: purges the actions finished 30 days before now and records how many', async () => {
    const { processor, actions, audit } = setup();
    actions.purgeFinished.mockResolvedValue(3);

    await processor.purge(NOW);

    expect(actions.purgeFinished).toHaveBeenCalledWith(new Date(NOW.getTime() - 30 * 86_400_000));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'system.operator.retention', resourceType: 'operator-action', resourceId: 'all',
      summary: 'purged 3 finished actions', projectId: null,
    }));
  });

  it('AC-12: records no action audit entry when no action was purged', async () => {
    const { processor, actions, audit } = setup();

    await processor.purge(NOW);

    expect(actions.purgeFinished).toHaveBeenCalledTimes(1);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('AC-13: still purges the actions when purging the findings rejects', async () => {
    const { processor, repo, actions } = setup();
    repo.purgeClosed.mockRejectedValue(new Error('db down'));
    actions.purgeFinished.mockResolvedValue(1);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await expect(processor.purge(NOW)).resolves.toBeUndefined();

    expect(actions.purgeFinished).toHaveBeenCalledWith(new Date(NOW.getTime() - 30 * 86_400_000));
  });
});

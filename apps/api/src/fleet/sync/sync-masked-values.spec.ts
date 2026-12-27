import { Logger } from '@nestjs/common';
import { createMock } from '@golevelup/ts-vitest';
import type { PlacementService } from '../jobs/placement.service';
import type { RunnerNotifier } from '../jobs/runner-notifier';
import type { IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import type { CommandAckProcessor } from './command-ack.processor';
import type { JobVariableGranter } from './job-variable.granter';
import type { MaskedValueGranter } from './masked-value.granter';
import { SyncService } from './sync.service';

const base = { protocolVersion: 4, bootId: 'b1', daemonVersion: '1', freeSlots: 0, jobs: [], commandAcks: [], tokenRequests: [] };
const request = (name: string) => ({ jobId: 'j1', leaseEpoch: 1, name });

function harness() {
  const repo = createMock<IFleetJobRepository>();
  repo.recordRunnerSync.mockResolvedValue({ previousBootId: 'b1', enabled: true });
  repo.findPendingCommands.mockResolvedValue([]);
  const notifier = createMock<RunnerNotifier>();
  const variables = createMock<JobVariableGranter>();
  const masked = createMock<MaskedValueGranter>();
  masked.grant.mockResolvedValue({ maskedValues: [], maskedValueErrors: [], unknownJobIds: [] });
  const service = new SyncService(
    repo, createMock(), createMock<CommandAckProcessor>({ process: async () => ({ live: [] }) }),
    createMock<PlacementService>(), createMock(), notifier, { syncWaitMs: 5_000 },
    createMock(), createMock(), createMock(), createMock(), createMock(), createMock(),
    createMock<ChatThreadRepository>({ archivedThreadIds: async () => [] }), createMock(), createMock(), createMock(),
    variables, masked,
  );
  const sync = (over: Record<string, unknown> = {}) => service.sync('runner1', { ...base, ...over });
  return { notifier, variables, masked, sync };
}

describe('sync masked value requests', () => {
  beforeEach(() => vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined));
  afterEach(() => vi.restoreAllMocks());

  it('leaves both keys out, and asks nothing, when the request has none', async () => {
    const h = harness();

    const response = await h.sync();

    expect(response).not.toHaveProperty('maskedValues');
    expect(response).not.toHaveProperty('maskedValueErrors');
    expect(h.masked.grant).not.toHaveBeenCalled();
  });

  it('carries both keys for an empty list', async () => {
    const h = harness();

    expect(await h.sync({ maskedValueRequests: [] })).toMatchObject({ maskedValues: [], maskedValueErrors: [] });
  });

  it('answers a value at once, without the long poll', async () => {
    const h = harness();
    const maskedValues = [{ jobId: 'j1', name: 'API_KEY', value: 'sentinel-value' }];
    h.masked.grant.mockResolvedValue({ maskedValues, maskedValueErrors: [], unknownJobIds: [] });

    const response = await h.sync({ maskedValueRequests: [request('API_KEY')] });

    expect(response).toMatchObject({ maskedValues, maskedValueErrors: [] });
    expect(h.masked.grant).toHaveBeenCalledExactlyOnceWith('runner1', [request('API_KEY')], true);
    expect(h.notifier.wait).not.toHaveBeenCalled();
  });

  it('answers a refusal at once, and passes on unknown jobs once', async () => {
    const h = harness();
    h.masked.grant.mockResolvedValue({ maskedValues: [], maskedValueErrors: [], unknownJobIds: ['j1'] });

    const response = await h.sync({ maskedValueRequests: [request('API_KEY')] });

    expect(response.unknownJobIds).toEqual(['j1']);
    expect(h.notifier.wait).not.toHaveBeenCalled();
  });

  it('answers every name store_unavailable when granting fails as a whole', async () => {
    const h = harness();
    h.masked.grant.mockRejectedValue(new TypeError('sentinel-value'));

    const response = await h.sync({ maskedValueRequests: [request('A_KEY'), request('B_KEY'), request('A_KEY')] });

    expect(response.maskedValues).toEqual([]);
    expect(response.maskedValueErrors).toEqual([
      { jobId: 'j1', name: 'A_KEY', reason: 'store_unavailable' },
      { jobId: 'j1', name: 'B_KEY', reason: 'store_unavailable' },
    ]);
    expect(Logger.prototype.error).toHaveBeenCalledExactlyOnceWith('Sync: masked values for runner runner1 failed: TypeError');
  });

  it('reads job variables and masked values at the same time', async () => {
    const h = harness();
    let release: () => void = () => undefined;
    h.variables.grant.mockImplementation(() => new Promise((settle) => {
      release = () => settle({ jobVariables: [], jobVariableErrors: [], unknownJobIds: [] });
    }));
    // The variables finish only once the masked values have been asked for.
    h.masked.grant.mockImplementation(async () => {
      release();
      return { maskedValues: [], maskedValueErrors: [], unknownJobIds: [] };
    });

    await expect(h.sync({
      variableRequests: [{ jobId: 'j1', leaseEpoch: 1 }], maskedValueRequests: [request('API_KEY')],
    })).resolves.toBeDefined();
  });
});

import type { LiveFleetJobEvent } from '../../live/live-event';
import type { FleetCommandRecord, FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import { CommandAckProcessor } from './command-ack.processor';
import { mockAuditRecorder } from '../../common/test-helpers/global-stubs.module';
import { currentBookkeepingReason } from '../../action-context/audit-coverage';
import { CANCEL_CUTOFF_DETAIL } from '../common/protocol';

const NOW = new Date('2026-10-03T10:00:00.000Z');

const JOB_LIVE: LiveFleetJobEvent = { id: 'e1', type: 'fleet_job', projectId: 'p1', jobId: 'job-1', state: 'CRASHED', at: NOW.toISOString() };

const runningJob: FleetJobRecord = {
  id: 'job-1', projectId: 'p1', repoId: 'repo-1', ref: 'main', command: 'RUN', feature: 'demo', planFrom: null, threadId: null,
  profiles: [], maxCostUsd: '10', bashMode: 'escalate', approvalTimeoutSec: 600, selectorLabels: [], pinnedRunnerId: null,
  runnerId: 'r1', runnerBootId: 'boot-1', leaseEpoch: 1, state: 'RUNNING', stateReason: null, requestedById: 'u1',
  queuedAt: NOW, assignedAt: NOW, startedAt: NOW, finishedAt: null, cancelRequestedAt: null, naxRunId: null,
  naxLogRunId: null, naxCostRunId: null, progress: null, currentStoryId: null, currentPhase: null, costSpentUsd: '0',
  costCarriedUsd: '0', firstStartedAt: NOW, cancelReason: null, scheduleId: null, coalescedCount: 0, scheduleCountedAt: null,
  lastHeartbeatAt: null, finishResult: null, escalationReason: null, exitCode: null, resultBranch: null, resultSha: null,
  resultPrUrl: null, wipPush: null, stories: null, storiesTruncated: false, postRun: null, configResult: null, eventSeq: 0, ackedRunnerSeq: 0, attributedAt: null,
  updatedAt: NOW, workflow: null,
};

const command = (over: Partial<FleetCommandRecord> = {}): FleetCommandRecord => ({
  id: 'cmd-1', runnerId: 'r1', jobId: 'job-1', type: 'ASSIGN', leaseEpoch: 1, payload: {},
  createdAt: NOW, deliveredAt: NOW, ackedAt: null, ackResult: null, ...over,
});

function makeProcessor(commandRecord: FleetCommandRecord) {
  let cmd = commandRecord;
  let job: FleetJobRecord = runningJob;
  const repo = {
    findCommand: vi.fn(async () => cmd),
    lockById: vi.fn(async () => job),
    ackCommand: vi.fn(async (_id: string, _result: string) => true),
    findRunnerHeld: vi.fn(async () => []),
    findPendingCommand: vi.fn(async () => null),
    update: vi.fn(),
    createCommand: vi.fn(),
  };
  const transitions = { apply: vi.fn(async () => ({ job: runningJob, live: JOB_LIVE })) };
  const fence = { holds: vi.fn(() => true), abandon: vi.fn() };
  const activity = { record: vi.fn() };
  const approvals = { lockByRequest: vi.fn(), setOutcome: vi.fn() };
  const tx = { run: (fn: () => unknown) => fn() };
  const processor = new CommandAckProcessor(repo as never, transitions as never, fence as never, activity as never, approvals as never, tx as never, mockAuditRecorder);
  const seedCommand = (c: FleetCommandRecord) => { cmd = c; };
  const seedJob = (j: FleetJobRecord) => { job = j; };
  return { processor, repo, transitions, fence, approvals, seedCommand, seedJob };
}

describe('CommandAckProcessor live lists (S1.5 2a)', () => {
  it('US-002 AC-7: cancel cutoff clears all requester fields in one update', async () => {
    const cancel = command({ type: 'CANCEL' });
    const { processor, repo } = makeProcessor(cancel);
    await processor.process('r1', 'boot-1', [{ commandId: cancel.id, leaseEpoch: 1, result: 'rejected', detail: CANCEL_CUTOFF_DETAIL }], NOW);
    expect(repo.update).toHaveBeenCalledWith('job-1', {
      cancelRequestedAt: null, cancelRequestedById: null, cancelRequestedByType: null, cancelReason: null,
    });
  });
  it('AC-12: marks pending ASSIGN boot reconciliation on its update', async () => {
    const { processor, repo } = makeProcessor(command());
    repo.findRunnerHeld.mockResolvedValue([{ ...runningJob, state: 'ASSIGNED', runnerBootId: 'old-boot' }]);
    repo.findPendingCommand.mockResolvedValue(command());
    repo.update.mockImplementation(async () => {
      expect(currentBookkeepingReason()).toBe('runner.boot-reconcile');
    });
    await processor.reconcileBoot('r1', 'new-boot', NOW, false);
    expect(repo.update).toHaveBeenCalledWith('job-1', { runnerBootId: 'new-boot' });
  });

  it('AC-13: READOPT creation after reboot is outside bookkeeping', async () => {
    const { processor, repo } = makeProcessor(command());
    repo.findRunnerHeld.mockResolvedValue([{ ...runningJob, runnerBootId: 'old-boot' }]);
    repo.findPendingCommand.mockResolvedValue(null);
    repo.createCommand.mockImplementation(async () => {
      expect(currentBookkeepingReason()).toBeUndefined();
    });
    await processor.reconcileBoot('r1', 'new-boot', NOW, true);
    expect(repo.createCommand).toHaveBeenCalledWith(expect.objectContaining({ type: 'READOPT' }));
  });

  it('marks the exact command ack write as runner.command-ack', async () => {
    const { processor, repo } = makeProcessor(command({ type: 'ASSIGN' }));
    repo.ackCommand.mockImplementation(async () => { expect(currentBookkeepingReason()).toBe('runner.command-ack'); return true; });
    await processor.process('r1', 'boot-1', [{ commandId: 'cmd-1', leaseEpoch: 1, result: 'ok' }], NOW);
    expect(repo.ackCommand).toHaveBeenCalledTimes(1);
  });

  it('an ok ASSIGN ack returns no job and no approval events', async () => {
    const { processor } = makeProcessor(command({ type: 'ASSIGN' }));
    await expect(processor.process('r1', 'boot-1', [{ commandId: 'cmd-1', leaseEpoch: 1, result: 'ok' }], NOW))
      .resolves.toEqual({ live: [] });
  });

  it('a rejected READOPT on a RUNNING job returns the job live event (plan D263)', async () => {
    const { processor, transitions } = makeProcessor(command({ type: 'READOPT' }));
    transitions.apply.mockImplementation(async () => {
      expect(currentBookkeepingReason()).toBeUndefined();
      return { job: runningJob, live: JOB_LIVE };
    });
    const result = await processor.process('r1', 'boot-2', [{ commandId: 'cmd-1', leaseEpoch: 1, result: 'rejected', detail: 'no' }], NOW);
    expect(transitions.apply).toHaveBeenCalledWith(expect.objectContaining({ to: 'CRASHED', by: 'server' }));
    expect(result).toEqual({ live: [JOB_LIVE] });
  });
});

describe('THREAD_PUBLISH acks (US-004)', () => {
  const publishAck = (commandId: string, result: 'ok' | 'rejected', detail?: string) => ({ commandId, leaseEpoch: 1, result, ...(detail ? { detail } : {}) });
  const threadPublishCommand = (): FleetCommandRecord => ({
    id: 'cmd-p', runnerId: 'r1', jobId: 'job-1', type: 'THREAD_PUBLISH', leaseEpoch: 1, payload: {},
    createdAt: NOW, deliveredAt: NOW, ackedAt: null, ackResult: null,
  });

  it('AC-5: observes thread.input-ack for a THREAD_INPUT acknowledgement', async () => {
    const inputCommand: FleetCommandRecord = { ...threadPublishCommand(), id: 'cmd-input', type: 'THREAD_INPUT' };
    const { repo } = makeProcessor(inputCommand);
    const threadEffects = { onInputAck: vi.fn(async () => { expect(currentBookkeepingReason()).toBe('thread.input-ack'); return []; }) };
    const withThreads = new CommandAckProcessor(repo as never, { apply: vi.fn() } as never, { holds: () => true, abandon: vi.fn() } as never,
      { record: vi.fn() } as never, { lockById: vi.fn(), setOutcome: vi.fn() } as never, { run: (fn: () => unknown) => fn() } as never, mockAuditRecorder, threadEffects as never);

    await withThreads.process('r1', 'boot-1', [publishAck('cmd-input', 'rejected', 'input_failed')], NOW);

    expect(threadEffects.onInputAck).toHaveBeenCalledWith(expect.objectContaining({ type: 'THREAD_INPUT' }), 'rejected', 'input_failed');
  });

  it('AC-8: routes a rejected THREAD_PUBLISH ack to the thread effects with its detail', async () => {
    const { repo } = makeProcessor(threadPublishCommand());
    const threadEffects = { onInputAck: vi.fn(async () => { expect(currentBookkeepingReason()).toBe('thread.input-ack'); return []; }) };
    const withThreads = new CommandAckProcessor(repo as never, { apply: vi.fn() } as never, { holds: () => true, abandon: vi.fn() } as never,
      { record: vi.fn() } as never, { lockById: vi.fn(), setOutcome: vi.fn() } as never, { run: (fn: () => unknown) => fn() } as never, mockAuditRecorder, threadEffects as never);
    await withThreads.process('r1', 'boot-1', [publishAck('cmd-p', 'rejected', 'turn_running')], NOW);
    expect(threadEffects.onInputAck).toHaveBeenCalledWith(expect.objectContaining({ type: 'THREAD_PUBLISH' }), 'rejected', 'turn_running');
  });

  it('AC-8: a rejected THREAD_PUBLISH ack does not move the job state', async () => {
    const { processor, transitions } = makeProcessor(threadPublishCommand());
    await processor.process('r1', 'boot-1', [publishAck('cmd-p', 'rejected', 'turn_running')], NOW);
    expect(transitions.apply).not.toHaveBeenCalled();
  });

  it('AC-9: an ok THREAD_PUBLISH ack is routed to the thread effects and returns no live events', async () => {
    const { repo } = makeProcessor(threadPublishCommand());
    const threadEffects = { onInputAck: vi.fn(async () => []) };
    const withThreads = new CommandAckProcessor(repo as never, { apply: vi.fn() } as never, { holds: () => true, abandon: vi.fn() } as never,
      { record: vi.fn() } as never, { lockById: vi.fn(), setOutcome: vi.fn() } as never, { run: (fn: () => unknown) => fn() } as never, mockAuditRecorder, threadEffects as never);
    const result = await withThreads.process('r1', 'boot-1', [publishAck('cmd-p', 'ok')], NOW);
    expect(threadEffects.onInputAck).toHaveBeenCalledWith(expect.objectContaining({ type: 'THREAD_PUBLISH' }), 'ok', '');
    expect(result).toEqual({ live: [] });
  });

  /**
   * B3 (whole-branch review): a decision's delivery outcome is a thread change the open page must see. The ack moves no
   * job state, so the event it returns carries the thread event and nothing else changes for job consumers.
   */
  it('B3: a THREAD_ANSWER ack whose thread events exist returns an event carrying them', async () => {
    const answerCommandRecord: FleetCommandRecord = {
      ...threadPublishCommand(), id: 'cmd-a', type: 'THREAD_ANSWER', payload: { requestId: 'r1', decision: 'allow' },
    };
    const { repo } = makeProcessor(answerCommandRecord);
    const threadEvent = { id: 'te1', type: 'thread' as const, threadId: 'th1', at: NOW.toISOString() };
    const threadEffects = { onInputAck: vi.fn(async () => [threadEvent]) };
    const withThreads = new CommandAckProcessor(repo as never, { apply: vi.fn() } as never, { holds: () => true, abandon: vi.fn() } as never,
      { record: vi.fn() } as never, { lockById: vi.fn(), setOutcome: vi.fn() } as never, { run: (fn: () => unknown) => fn() } as never, mockAuditRecorder, threadEffects as never);

    const result = await withThreads.process('r1', 'boot-1', [publishAck('cmd-a', 'rejected', 'expired')], NOW);

    expect(threadEffects.onInputAck).toHaveBeenCalledWith(expect.objectContaining({ type: 'THREAD_ANSWER' }), 'rejected', 'expired');
    expect(result.live).toEqual([expect.objectContaining({ type: 'fleet_job', jobId: 'job-1', state: 'RUNNING', threadEvents: [threadEvent] })]);
  });

  it('B3 (control): a thread ack with no thread event returns no live events and does not move the job', async () => {
    const answerCommandRecord: FleetCommandRecord = {
      ...threadPublishCommand(), id: 'cmd-a', type: 'THREAD_ANSWER', payload: { requestId: 'r1', decision: 'allow' },
    };
    const { repo, transitions } = makeProcessor(answerCommandRecord);
    const threadEffects = { onInputAck: vi.fn(async () => []) };
    const withThreads = new CommandAckProcessor(repo as never, { apply: vi.fn() } as never, { holds: () => true, abandon: vi.fn() } as never,
      { record: vi.fn() } as never, { lockById: vi.fn(), setOutcome: vi.fn() } as never, { run: (fn: () => unknown) => fn() } as never, mockAuditRecorder, threadEffects as never);

    await expect(withThreads.process('r1', 'boot-1', [publishAck('cmd-a', 'rejected', 'expired')], NOW)).resolves.toEqual({ live: [] });
    expect(transitions.apply).not.toHaveBeenCalled();
  });
});

/**
 * thread-steer US-003: a THREAD_STEER ack reaches the same thread effects as the other thread commands, so the
 * rejected one can turn its message waiting (and ask for the waiting check after the ack's transaction commits).
 */
describe('THREAD_STEER acks (thread-steer US-003)', () => {
  const steerAck = (result: 'ok' | 'rejected', detail?: string) => ({ commandId: 'cmd-s', leaseEpoch: 1, result, ...(detail ? { detail } : {}) });
  const steerCommand = (): FleetCommandRecord => ({
    id: 'cmd-s', runnerId: 'r1', jobId: 'job-1', type: 'THREAD_STEER', leaseEpoch: 1, payload: { messageId: 'm1', text: 'go left' },
    createdAt: NOW, deliveredAt: NOW, ackedAt: null, ackResult: null,
  });

  const withEffects = (threadEffects: object) => {
    const { repo, transitions } = makeProcessor(steerCommand());
    const processor = new CommandAckProcessor(repo as never, transitions as never, { holds: () => true, abandon: vi.fn() } as never,
      { record: vi.fn() } as never, { lockById: vi.fn(), setOutcome: vi.fn() } as never, { run: (fn: () => unknown) => fn() } as never, mockAuditRecorder, threadEffects as never);
    return { processor, transitions };
  };

  it('AC-5: a rejected steer ack is routed to the thread effects with its detail, without moving the job', async () => {
    const threadEffects = { onInputAck: vi.fn(async () => []) };
    const { processor, transitions } = withEffects(threadEffects);

    const result = await processor.process('r1', 'boot-1', [steerAck('rejected', 'turn_over')], NOW);

    expect(threadEffects.onInputAck).toHaveBeenCalledWith(expect.objectContaining({ type: 'THREAD_STEER' }), 'rejected', 'turn_over');
    expect(transitions.apply).not.toHaveBeenCalled();
    expect(result).toEqual({ live: [] });
  });

  it('AC-12: an ok steer ack is routed too, so its payload is scrubbed', async () => {
    const threadEffects = { onInputAck: vi.fn(async () => []) };
    const { processor } = withEffects(threadEffects);

    await processor.process('r1', 'boot-1', [steerAck('ok')], NOW);

    expect(threadEffects.onInputAck).toHaveBeenCalledWith(expect.objectContaining({ type: 'THREAD_STEER' }), 'ok', '');
  });

  it('carries the thread events a steer ack changed on the fleet live event', async () => {
    const threadEvent = { id: 'te1', type: 'thread' as const, threadId: 'th1', at: NOW.toISOString() };
    const messageEvent = { id: 'te2', type: 'message' as const, threadId: 'th1', messageId: 'm1', at: NOW.toISOString() };
    const { processor } = withEffects({ onInputAck: vi.fn(async () => [messageEvent, threadEvent]) });

    const result = await processor.process('r1', 'boot-1', [steerAck('rejected', 'turn_over')], NOW);

    expect(result.live).toEqual([expect.objectContaining({
      type: 'fleet_job', jobId: 'job-1', state: 'RUNNING', threadEvents: [messageEvent, threadEvent],
    })]);
  });
});

describe('APPROVAL_ANSWER acks (spec §3, plan D268)', () => {
  it.each([['ok', undefined], ['rejected', 'callback_failed:429']] as const)('stores %s as outcome.delivery', async (result, detail) => {
    const { processor, approvals, transitions, seedCommand, seedJob } = makeProcessor(command({ type: 'APPROVAL_ANSWER', leaseEpoch: 2, payload: { approvalId: 'a1', naxAskId: 'ask-1', choice: 'allow' } }));
    seedCommand({ id: 'c1', type: 'APPROVAL_ANSWER', runnerId: 'r1', jobId: 'j1', leaseEpoch: 2, payload: { approvalId: 'a1', naxAskId: 'ask-1', choice: 'allow' }, createdAt: NOW, deliveredAt: NOW, ackedAt: null, ackResult: null });
    seedJob({ ...runningJob, id: 'j1', runnerId: 'r1', leaseEpoch: 2, state: 'RUNNING' });
    approvals.lockByRequest.mockResolvedValue({ requestId: 'a1', outcome: null });
    approvals.setOutcome.mockImplementation(async () => {
      expect(currentBookkeepingReason()).toBe('runner.command-ack');
    });
    const out = await processor.process('r1', 'boot', [{ commandId: 'c1', leaseEpoch: 2, result, ...(detail ? { detail } : {}) }], NOW);
    expect(approvals.setOutcome).toHaveBeenCalledWith('a1', { delivery: { result, detail: detail ?? null, at: NOW.toISOString() } });
    expect(out.live).toEqual([]);
    expect(transitions.apply).not.toHaveBeenCalled();
  });

  it('does not overwrite delivery when a concurrent duplicate ack loses the conditional ack write', async () => {
    const { processor, approvals, repo } = makeProcessor(command({ type: 'APPROVAL_ANSWER', payload: { approvalId: 'request-race' } }));
    approvals.lockByRequest.mockResolvedValue({ requestId: 'request-race', outcome: null });
    repo.ackCommand.mockImplementation(async (_id, result) => result === 'ok');

    await Promise.all([
      processor.process('r1', 'boot-1', [{ commandId: 'cmd-1', leaseEpoch: 1, result: 'ok' }], NOW),
      processor.process('r1', 'boot-1', [{ commandId: 'cmd-1', leaseEpoch: 1, result: 'rejected', detail: 'late duplicate' }], new Date(NOW.getTime() + 1_000)),
    ]);

    expect(repo.ackCommand).toHaveBeenCalledTimes(2);
    expect(approvals.setOutcome).toHaveBeenCalledTimes(1);
    expect(approvals.setOutcome).toHaveBeenCalledWith('request-race', {
      delivery: { result: 'ok', detail: null, at: NOW.toISOString() },
    });
  });

  it('AC-2: truncates an error detail to 200 characters', async () => {
    const { processor, approvals } = makeProcessor(command({ type: 'APPROVAL_ANSWER', payload: { approvalId: 'request-1' } }));
    approvals.lockByRequest.mockResolvedValue({ requestId: 'request-1', outcome: null });
    const detail = 'x'.repeat(300);

    await processor.process('r1', 'boot-1', [{ commandId: 'cmd-1', leaseEpoch: 1, result: 'rejected', detail }], NOW);

    expect(approvals.setOutcome).toHaveBeenCalledWith('request-1', {
      delivery: { result: 'rejected', detail: 'x'.repeat(200), at: NOW.toISOString() },
    });
  });

  it('AC-3: preserves existing link outcome fields', async () => {
    const { processor, approvals } = makeProcessor(command({ type: 'APPROVAL_ANSWER', payload: { approvalId: 'request-2' } }));
    approvals.lockByRequest.mockResolvedValue({ requestId: 'request-2', outcome: { resumedAmountUsd: '12.50' } });

    await processor.process('r1', 'boot-1', [{ commandId: 'cmd-1', leaseEpoch: 1, result: 'ok' }], NOW);

    expect(approvals.setOutcome).toHaveBeenCalledWith('request-2', {
      resumedAmountUsd: '12.50', delivery: { result: 'ok', detail: null, at: NOW.toISOString() },
    });
  });

  it('AC-4: does not look up or write a link for a null approvalId, but persists the ack', async () => {
    const { processor, approvals, repo } = makeProcessor(command({ type: 'APPROVAL_ANSWER', payload: { approvalId: null } }));

    await processor.process('r1', 'boot-1', [{ commandId: 'cmd-1', leaseEpoch: 1, result: 'ok' }], NOW);

    expect(approvals.lockByRequest).not.toHaveBeenCalled();
    expect(approvals.setOutcome).not.toHaveBeenCalled();
    expect(repo.ackCommand).toHaveBeenCalledWith('cmd-1', 'ok', NOW);
  });

  it('AC-5: does not write an outcome when approvalId has no link', async () => {
    const { processor, approvals } = makeProcessor(command({ type: 'APPROVAL_ANSWER', payload: { approvalId: 'unknown' } }));
    approvals.lockByRequest.mockResolvedValue(null);

    await processor.process('r1', 'boot-1', [{ commandId: 'cmd-1', leaseEpoch: 1, result: 'ok' }], NOW);

    expect(approvals.lockByRequest).toHaveBeenCalledWith('unknown');
    expect(approvals.setOutcome).not.toHaveBeenCalled();
  });
});

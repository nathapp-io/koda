import { mockAuditRecorder } from '../../common/test-helpers/global-stubs.module';
import { FleetJobsService } from './fleet-jobs.service';
import type { FleetJobRecord } from './domain/fleet-job.domain';
import { FleetJobOutcomeRecorder } from './job-outcome.recorder';
import { parseCapabilitiesCore } from '../common/capabilities-core';
import enFleet from '../../i18n/en/fleet.json';
import zhFleet from '../../i18n/zh/fleet.json';

const now = new Date('2026-10-01T00:00:00.000Z');
const baseJob = (over: Partial<FleetJobRecord> = {}): FleetJobRecord => ({
  id: 'j', projectId: 'p', repoId: 'r', ref: 'main', command: 'AGENT', feature: 'mission-review', planFrom: null, profiles: [],
  maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600, selectorLabels: [], pinnedRunnerId: null, runnerId: null,
  runnerBootId: null, leaseEpoch: 1, state: 'FAILED', stateReason: null, requestedById: 'u', requestedByType: 'USER', queuedAt: now,
  assignedAt: null, startedAt: null, finishedAt: now, cancelRequestedAt: null, naxRunId: null, naxLogRunId: null,
  naxCostRunId: null, progress: null, currentStoryId: null, currentPhase: null, costSpentUsd: '0', costCarriedUsd: '0',
  firstStartedAt: null, cancelReason: null, scheduleId: null, coalescedCount: 0, scheduleCountedAt: null, lastHeartbeatAt: null,
  finishResult: null, escalationReason: null, exitCode: null, resultBranch: null, resultSha: null, resultPrUrl: null,
  wipPush: null, stories: null, storiesTruncated: false, postRun: null, workflow: null, configResult: null, eventSeq: 0,
  ackedRunnerSeq: 0, attributedAt: null, updatedAt: now, ...over,
}) as FleetJobRecord;

const buildService = (current: FleetJobRecord) => {
  const repo = { lockById: vi.fn().mockResolvedValue(current), withdrawPendingCommands: vi.fn(), detachFromStoppedFlow: vi.fn() };
  const transitions = { apply: vi.fn().mockResolvedValue({ job: current, live: null }) };
  const service = new FleetJobsService(repo as never, { placeJob: vi.fn() } as never, {} as never, { publish: vi.fn() } as never,
    transitions as never, {} as never, { assertNotPaused: vi.fn() } as never,
    { run: vi.fn((fn: () => Promise<unknown>) => fn()) } as never, {} as never, {} as never, {} as never, {} as never,
    mockAuditRecorder, {} as never, {} as never);
  return { service, transitions };
};

describe('mission review AGENT jobs', () => {
  it('AC-5: rejects missionReview metadata on a RUN dispatch', async () => {
    const repo = { findRepo: vi.fn().mockResolvedValue({ id: 'r', projectId: 'p', defaultBranch: 'main' }) };
    const service = new FleetJobsService(repo as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, mockAuditRecorder, {} as never, {} as never);
    await expect(service.dispatch('u', 'p', { repoId: 'r', command: 'RUN', feature: 'f', maxCostUsd: 1 } as never,
      { missionReview: { missionId: 'm', key: 'checkpoint:1' } })).rejects.toMatchObject({ prefix: 'fleet.dispatchInput' });
  });

  it('AC-14: both mission review errors have 409 messages in English and Chinese', () => {
    for (const catalog of [enFleet, zhFleet]) {
      expect(catalog.missionReviewExists['409']).toEqual(expect.stringMatching(/\S/));
      expect(catalog.missionReviewRequeue['409']).toEqual(expect.stringMatching(/\S/));
    }
  });
  it('AC-6: refuses requeue for a review key', async () => {
    const { service, transitions } = buildService(baseJob({ missionReviewKey: 'checkpoint:1' }));
    await expect(service.requeueLocked('u', 'p', 'j', {}, now)).rejects.toMatchObject({ prefix: 'fleet.missionReviewRequeue' });
    expect(transitions.apply).not.toHaveBeenCalled();
  });

  it('AC-7: ordinary AGENT requeue is not refused as a mission review', async () => {
    const { service } = buildService(baseJob());
    await expect(service.requeueLocked('u', 'p', 'j', {}, now)).resolves.toBeDefined();
  });

  it('AC-8: terminal review jobs do not enqueue a job outcome', async () => {
    const outbox = { record: vi.fn() };
    const recorder = new FleetJobOutcomeRecorder({ findRepo: vi.fn() } as never, outbox as never);
    await recorder.onTerminal(baseJob({ state: 'COMPLETED', missionReviewKey: 'checkpoint:1' }));
    expect(outbox.record).not.toHaveBeenCalled();
  });

  it('AC-12/13: missionReview capability requires missions and is retained when valid', () => {
    const raw = { nax: { version: '1', protocols: ['native'] }, sandbox: { available: true, probedAt: 'now' }, profiles: {}, credentials: [], tools: { git: true, gh: true, glab: true }, executors: ['host'], agentsRun: true, missions: true, missionReview: true };
    expect(parseCapabilitiesCore(raw).missionReview).toBe(true);
    expect(() => parseCapabilitiesCore({ ...raw, missions: undefined })).toThrow();
  });
});

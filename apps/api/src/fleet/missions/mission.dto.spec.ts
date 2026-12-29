import type { CheckpointRecord, MissionRecord } from './domain/mission.domain';
import { MissionCheckpointDto, MissionDetailDto } from './dto/mission.dto';

describe('MissionDetailDto.of', () => {
  const mission: MissionRecord = {
    id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'plan.md',
    planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null,
    model: 'p/model', reviewModel: null, mergeAllowed: false, costCapUsd: '5.0000', maxPhases: 2, phaseTimeoutSec: 3600,
    protectedPaths: [], state: 'PAUSED', stopReason: null, stopDetail: null, spentUsd: '5.0000',
    createdByType: 'USER', createdById: 'u1', approvalRequestId: null,
  };
  const detail = (limitReached: 'budget' | 'max_phases' | null) => ({
    mission, phases: [], items: [], checkpoints: [],
    overview: { createdAt: new Date(0), repository: 'o/r', openItems: 0 }, limitReached, changes: [],
  });

  it('preserves a reached limit and null in the API DTO', () => {
    expect(MissionDetailDto.of(detail('budget')).limitReached).toBe('budget');
    expect(MissionDetailDto.of(detail(null)).limitReached).toBeNull();
  });
});

describe('MissionCheckpointDto.from', () => {
  it('returns non-null merge outcome and SHA from the checkpoint record', () => {
    const record: CheckpointRecord = {
      id: 'cp1', missionId: 'mission1', number: 1, phaseNumber: 5,
      headSha: 'head', baseSha: 'base', prNumber: 7, prUrl: 'https://github.com/o/r/pull/7',
      changes: [], violations: [], reviewAttempt: 1, reviewJobId: null, reviewed: true, findings: [], ciState: 'green',
      preparedAt: new Date(1), ciReadAt: new Date(2), waitSince: null, outcome: 'clean', detail: null,
      createdAt: new Date(0), finishedAt: new Date(3), mergeOutcome: 'merged', mergeSha: 'merge-sha',
    };
    expect(MissionCheckpointDto.from(record)).toMatchObject({ mergeOutcome: 'merged', mergeSha: 'merge-sha' });
  });
});

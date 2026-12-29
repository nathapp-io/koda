import type { CheckpointRecord, MissionChange, MissionRecord } from './domain/mission.domain';
import { MissionCheckpointDto, MissionDetailDto } from './dto/mission.dto';

describe('MissionDetailDto.of', () => {
  const mission: MissionRecord = {
    id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'plan.md',
    planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null,
    model: 'p/model', reviewModel: null, mergeAllowed: false, costCapUsd: '5.0000', maxPhases: 2, phaseTimeoutSec: 3600,
    protectedPaths: [], state: 'PAUSED', stopReason: null, stopDetail: null, spentUsd: '5.0000',
    createdByType: 'USER', createdById: 'u1', approvalRequestId: null,
  };
  const detail = (limitReached: 'budget' | 'max_phases' | null, changes: MissionChange[] = []) => ({
    mission, phases: [], items: [], checkpoints: [],
    overview: { createdAt: new Date(0), repository: 'o/r', openItems: 0 }, limitReached, changes,
  });

  it('preserves a reached limit and null in the API DTO', () => {
    expect(MissionDetailDto.of(detail('budget')).limitReached).toBe('budget');
    expect(MissionDetailDto.of(detail(null)).limitReached).toBeNull();
  });

  it('maps populated changes in repository order with before, after, actor and settlement fields', () => {
    const makeChange = (id: string, model: string, outcome: MissionChange['outcome']): MissionChange => ({
      id, missionId: 'm1', before: { costCapUsd: '5.0000', maxPhases: 50, model: 'p/model', reviewModel: null },
      after: { costCapUsd: '20.0000', maxPhases: 50, model, reviewModel: null },
      askedByType: 'USER', askedById: 'u1', approvalRequestId: `ask-${id}`, approvedById: outcome === 'applied' ? 'u2' : null,
      outcome, createdAt: new Date(id === 'new' ? 2 : 1), settledAt: outcome === null ? null : new Date(3),
    });
    const dto = MissionDetailDto.of(detail(null, [makeChange('new', 'p/new', 'applied'), makeChange('old', 'p/old', null)]));
    expect(dto.changes.map((change) => change.id)).toEqual(['new', 'old']);
    expect(dto.changes[0]).toMatchObject({
      before: { model: 'p/model' }, after: { model: 'p/new' }, askedBy: { type: 'USER', id: 'u1' },
      approvedById: 'u2', outcome: 'applied', settledAt: new Date(3),
    });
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

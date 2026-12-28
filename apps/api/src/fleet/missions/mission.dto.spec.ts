import type { CheckpointRecord } from './domain/mission.domain';
import { MissionCheckpointDto } from './dto/mission.dto';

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

import { MissionExtendCommand, type MissionExtendInput } from './mission-extend.command';

const LIMITS = { costCapUsd: '10.0000', maxPhases: 50, model: 'provider/model', reviewModel: 'provider/reviewer' };

const INPUT: MissionExtendInput = {
  missionId: 'm1', changeId: 'c1', mission: 'demo', repository: 'acme/app', spentUsd: '1.0000',
  before: LIMITS, after: { ...LIMITS, costCapUsd: '20.0000' },
};

describe('MissionExtendCommand', () => {
  const command = new MissionExtendCommand();

  it('reads the key the request is opened under', () => {
    expect(command.key).toBe('fleet.mission.extend');
  });

  it('AC-14: accepts its own output', () => {
    expect(command.parse(command.parse(INPUT))).toEqual(INPUT);
  });

  it('AC-14: refuses an after without maxPhases', () => {
    const { maxPhases: _maxPhases, ...after } = INPUT.after;
    expect(() => command.parse({ ...INPUT, after })).toThrow('invalid fleet mission extend input');
  });

  it('refuses a before without one of the four values', () => {
    for (const missing of ['costCapUsd', 'maxPhases', 'model', 'reviewModel']) {
      const { [missing]: _dropped, ...before } = INPUT.before as unknown as Record<string, unknown>;
      expect(() => command.parse({ ...INPUT, before })).toThrow('invalid fleet mission extend input');
    }
  });

  it('refuses anything that is not the shape of the request', () => {
    for (const bad of [
      null, [], 'm1', {}, { ...INPUT, missionId: '' }, { ...INPUT, changeId: 7 }, { ...INPUT, mission: '' },
      { ...INPUT, repository: '' }, { ...INPUT, spentUsd: 5 }, { ...INPUT, before: null }, { ...INPUT, after: [] },
      { ...INPUT, after: { ...LIMITS, costCapUsd: 20 } }, { ...INPUT, after: { ...LIMITS, maxPhases: 50.5 } },
      { ...INPUT, after: { ...LIMITS, model: '' } }, { ...INPUT, after: { ...LIMITS, reviewModel: 9 } },
    ]) {
      expect(() => command.parse(bad)).toThrow('invalid fleet mission extend input');
    }
  });

  it('accepts a mission without a review model', () => {
    const after = { ...INPUT.after, reviewModel: null };
    expect(command.parse({ ...INPUT, before: { ...LIMITS, reviewModel: null }, after }))
      .toEqual({ ...INPUT, before: { ...LIMITS, reviewModel: null }, after });
  });
});

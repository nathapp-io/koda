import { runWithActionContext } from '../../action-context/action-context';
import { MissionExtendCommand, type MissionExtendInput } from './mission-extend.command';

const LIMITS = { costCapUsd: '10.0000', maxPhases: 50, model: 'provider/model', reviewModel: 'provider/reviewer' };

const INPUT: MissionExtendInput = {
  missionId: 'm1', changeId: 'c1', mission: 'demo', repository: 'acme/app', spentUsd: '1.0000',
  before: LIMITS, after: { ...LIMITS, costCapUsd: '20.0000' },
};

describe('MissionExtendCommand', () => {
  // The parser cases below read no collaborator: the command is built with stubs so that the spec type-checks.
  const command = new MissionExtendCommand(
    {
      lockById: vi.fn(async () => null), sumCost: vi.fn(async () => '0.0000'), phases: vi.fn(async () => []),
      settleChange: vi.fn(async () => false), setLimits: vi.fn(async () => undefined),
    } as never,
    { run: vi.fn((fn: () => Promise<unknown>) => fn()) } as never,
    { record: vi.fn(async () => undefined) } as never,
    { record: vi.fn(async () => undefined) } as never,
  );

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

  it.each([
    ['stopped mission', 'STOPPED', LIMITS, 'mission_ended'],
    ['stopped mission with changed terms', 'STOPPED', { ...LIMITS, model: 'provider/changed' }, 'mission_ended'],
    ['changed terms', 'RUNNING', { ...LIMITS, model: 'provider/new' }, 'terms_changed'],
    ['spend beyond new cap', 'RUNNING', LIMITS, 'floor_passed'],
  ] as const)('US-004: %s settles without changing limits', async (_label, state, liveLimits, outcome) => {
    const mission = { id: 'm1', projectId: 'p1', state, ...liveLimits };
    const repo = {
      lockById: vi.fn(async () => mission), findById: vi.fn(async () => mission), sumCost: vi.fn(async () => '21.0000'),
      phases: vi.fn(async () => []), settleChange: vi.fn(async () => true), setLimits: vi.fn(async () => undefined),
    };
    const audit = { record: vi.fn(async () => undefined) };
    const activity = { record: vi.fn(async () => undefined) };
    const tx = { run: vi.fn((fn: () => Promise<unknown>) => fn()) };
    const executor = new MissionExtendCommand(repo as never, tx as never, audit as never, activity as never);
    const result = await runWithActionContext({
      actor: { type: 'USER', id: 'approver' }, origin: 'rest', correlationId: 'c1',
      approval: { requestId: 'ask1', approverId: 'approver', requiredMode: 'human', satisfiedBy: 'human' },
    } as never, () => executor.execute(INPUT));
    expect(result).toEqual({ applied: false, outcome });
    expect(repo.setLimits).not.toHaveBeenCalled();
    expect(repo.settleChange).toHaveBeenCalledWith('c1', outcome, expect.any(Date), 'approver');
  });

  it('applies once after a successful settlement and attributes the audit and activity to the approver', async () => {
    const mission = { id: 'm1', projectId: 'p1', state: 'PAUSED', ...LIMITS };
    const repo = {
      lockById: vi.fn(async () => mission), sumCost: vi.fn(async () => '1.0000'), phases: vi.fn(async () => []),
      settleChange: vi.fn(async () => true), setLimits: vi.fn(async () => undefined),
    };
    const audit = { record: vi.fn(async () => undefined) };
    const activity = { record: vi.fn(async () => undefined) };
    const executor = new MissionExtendCommand(repo as never, { run: (fn: () => Promise<unknown>) => fn() } as never,
      audit as never, activity as never);
    const result = await runWithActionContext({
      actor: { type: 'USER', id: 'approver' }, origin: 'rest', correlationId: 'c1',
      approval: { requestId: 'ask1', approverId: 'approver', requiredMode: 'human', satisfiedBy: 'human' },
    } as never, () => executor.execute(INPUT));
    expect(result).toEqual({ applied: true, outcome: 'applied' });
    expect(repo.setLimits).toHaveBeenCalledWith('m1', INPUT.after);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ key: 'fleet.mission.extend', resourceId: 'm1' }));
    expect(activity.record).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'approver', action: 'mission.limits_changed' }));
  });

  it('does not set limits when the change has already been settled', async () => {
    const mission = { id: 'm1', projectId: 'p1', state: 'RUNNING', ...LIMITS };
    const repo = {
      lockById: vi.fn(async () => mission), sumCost: vi.fn(async () => '1.0000'), phases: vi.fn(async () => []),
      settleChange: vi.fn(async () => false), setLimits: vi.fn(async () => undefined),
    };
    const executor = new MissionExtendCommand(repo as never, { run: (fn: () => Promise<unknown>) => fn() } as never,
      { record: vi.fn() } as never, { record: vi.fn() } as never);
    const result = await runWithActionContext({
      actor: { type: 'USER', id: 'approver' }, origin: 'rest', correlationId: 'c1',
      approval: { requestId: 'ask1', approverId: 'approver', requiredMode: 'human', satisfiedBy: 'human' },
    } as never, () => executor.execute(INPUT));
    expect(result).toEqual({ applied: false, outcome: null });
    expect(repo.setLimits).not.toHaveBeenCalled();
  });
});

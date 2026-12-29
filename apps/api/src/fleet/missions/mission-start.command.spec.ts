import { runWithActionContext } from '../../action-context/action-context';
import type { MissionRecord, MissionState } from './domain/mission.domain';
import { MissionStartCommand, type MissionStartInput } from './mission-start.command';

const INPUT: MissionStartInput = {
  missionId: 'm1', repository: 'acme/app', branch: 'mission/demo', planPath: 'docs/plan.md', planThread: null, model: 'provider/model',
  reviewModel: 'provider/reviewer',
  costCapUsd: '20.0000', maxPhases: 50, minutesPerPhase: 60, protectedPaths: ['.gitlab/**'],
  gatesRunOnRunnerHostOutsideSandbox: true, onePhaseCanOvershootCostCap: true, kodaMayMerge: false,
  planNotice: { en: 'The plan is read in every phase.', zh: '每个阶段都会读取计划。' },
};

function harness(state: MissionState = 'PENDING', approvalRequestId = 'ask-1') {
  let mission = { id: 'm1', projectId: 'p1', state, approvalRequestId, stopReason: null as string | null } as MissionRecord;
  const store = {
    findById: vi.fn(async () => mission),
    lockById: vi.fn(async () => mission),
    setState: vi.fn(async (_id: string, from: MissionState[], to: MissionState, stop?: { reason: string }) => {
      if (!from.includes(mission.state)) return false;
      mission = { ...mission, state: to, stopReason: stop?.reason ?? null };
      return true;
    }),
  };
  const audit = { record: vi.fn(async () => undefined) };
  const activity = { record: vi.fn(async () => undefined) };
  const command = new MissionStartCommand(store as never, audit as never, activity as never);
  const inApproval = <T>(fn: () => Promise<T>) => runWithActionContext({
    actor: { type: 'USER', id: 'boss' }, origin: 'rest', correlationId: 'c1',
    approval: { requiredMode: 'human', satisfiedBy: 'human', requestId: 'ask-1', approverId: 'boss', approverType: 'USER' },
  } as never, fn);
  return { command, store, audit, activity, inApproval, mission: () => mission };
}

describe('MissionStartCommand', () => {
  it('approve moves PENDING to RUNNING once', async () => {
    const h = harness();
    expect(await h.inApproval(() => h.command.execute(INPUT))).toEqual({ applied: true });
    expect(h.mission().state).toBe('RUNNING');
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ key: 'fleet.mission.start', resourceId: 'm1' }));
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'mission.approved', actorId: 'boss' }));
    expect(await h.inApproval(() => h.command.execute(INPUT))).toEqual({ applied: false });
    expect(h.audit.record).toHaveBeenCalledTimes(1);
  });

  it('leaves a mission that waits on another request', async () => {
    const h = harness('PENDING', 'other');
    expect(await h.inApproval(() => h.command.execute(INPUT))).toEqual({ applied: false });
    expect(h.mission().state).toBe('PENDING');
  });

  it('reject stops with approval_rejected', async () => {
    const h = harness();
    await h.inApproval(() => h.command.onReject(INPUT));
    expect(h.mission()).toMatchObject({ state: 'STOPPED', stopReason: 'approval_rejected' });
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'mission.stopped' }));
  });

  it('accepts its own output and refuses anything else', () => {
    const h = harness();
    expect(h.command.parse(h.command.parse(INPUT))).toEqual(INPUT);
    for (const bad of [null, {}, { ...INPUT, missionId: '' }, { ...INPUT, protectedPaths: 'x' }, { ...INPUT, maxPhases: '5' }, { ...INPUT, planNotice: undefined }, { ...INPUT, planNotice: { en: 'x' } }, { ...INPUT, reviewModel: 7 }]) {
      expect(() => h.command.parse(bad)).toThrow('invalid fleet mission start input');
    }
  });

  it('defaults old approval input to kodaMayMerge false and accepts true', () => {
    const h = harness();
    const { kodaMayMerge: _kodaMayMerge, ...older } = INPUT;
    expect(h.command.parse(older).kodaMayMerge).toBe(false);
    expect(h.command.parse({ ...INPUT, kodaMayMerge: true }).kodaMayMerge).toBe(true);
    expect(() => h.command.parse({ ...INPUT, kodaMayMerge: 'yes' })).toThrow('invalid fleet mission start input');
  });

  it('AC-13: reads a request without planThread as null', () => {
    const h = harness();
    const { planThread: _planThread, ...withoutPlanThread } = INPUT as unknown as Record<string, unknown>;
    expect(h.command.parse(withoutPlanThread).planThread).toBeNull();
  });

  it('keeps the planThread of a request and refuses a malformed one', () => {
    const h = harness();
    const planThread = { threadId: 't1', version: 2, sha256: 'a'.repeat(64) };
    expect(h.command.parse({ ...INPUT, planThread }).planThread).toEqual(planThread);
    for (const bad of [
      { ...planThread, threadId: '' }, { ...planThread, version: 0 }, { ...planThread, sha256: '' }, 'thread-1',
    ]) {
      expect(() => h.command.parse({ ...INPUT, planThread: bad })).toThrow('invalid fleet mission start input');
    }
  });

  it('reads a request opened before review models as one with none', () => {
    const h = harness();
    const { reviewModel: _reviewModel, ...older } = INPUT;
    expect(h.command.parse(older)).toEqual({ ...INPUT, reviewModel: null });
    expect(h.command.parse({ ...older, reviewModel: null })).toEqual({ ...INPUT, reviewModel: null });
  });
});

import { NotFoundAppException } from '@nathapp/nestjs-common';
import { currentBookkeepingReason } from '../../action-context/audit-coverage';
import type { AuditRecordInput } from '../../audit/audit-recorder.service';
import type { AttentionKind } from '../dashboard/dashboard.types';
import {
  type IOperatorActionRepository,
  type OperatorActionRecord,
  type OperatorActionSwitchRecord,
  type OperatorActionKind,
} from './domain/operator-action.domain';
import {
  type CheckOutcome,
  type CloseReason,
  type IOperatorRepository,
  type OperatorCheckRecord,
} from './domain/operator.domain';
import { OperatorService } from './operator.service';

const checkRow = (id: AttentionKind, over: Partial<OperatorCheckRecord> = {}): OperatorCheckRecord => ({
  id, enabled: true, lastRunAt: null, lastOutcome: null, ...over,
});

const stopAction = (over: Partial<OperatorActionRecord> = {}): OperatorActionRecord => ({
  id: 'action-1',
  kind: 'stop_job',
  key: 'stop_job:job-1:1',
  subjectId: 'job-1',
  subjectName: 'quiet-feature',
  projectId: 'p1',
  projectSlug: 'web',
  evidence: { silentSec: 1801, leaseEpoch: 1, repo: 'acme/app', requestedById: 'user-1', requestedByType: 'USER' },
  outcome: 'pending',
  startedAt: new Date('2027-03-01T08:00:00.000Z'),
  finishedAt: null,
  ...over,
});

/** The service over mocked repositories: every read of the switches is what the test is about. */
function harness(over: {
  locked?: OperatorCheckRecord;
  open?: Array<{ id: string; key: string }>;
  closed?: number;
  openCounts?: Map<string, number>;
  switches?: OperatorActionSwitchRecord[];
  lockedAction?: boolean;
  page?: OperatorActionRecord[];
} = {}) {
  const repo = {
    listChecks: vi.fn<IOperatorRepository['listChecks']>(async () => []),
    lockCheck: vi.fn<IOperatorRepository['lockCheck']>(async (id) => over.locked ?? checkRow(id)),
    saveRun: vi.fn<IOperatorRepository['saveRun']>(async (_id: AttentionKind, _now: Date, _outcome: CheckOutcome) => undefined),
    setEnabled: vi.fn<IOperatorRepository['setEnabled']>(async (_id: AttentionKind, _enabled: boolean) => undefined),
    findOpen: vi.fn<IOperatorRepository['findOpen']>(async () => over.open ?? []),
    saveSeen: vi.fn<IOperatorRepository['saveSeen']>(async () => undefined),
    close: vi.fn<IOperatorRepository['close']>(async (_ids: readonly string[], _now: Date, _reason: CloseReason) => over.closed ?? 0),
    countOpenFindings: vi.fn<IOperatorRepository['countOpenFindings']>(async () => over.openCounts ?? new Map<string, number>()),
    listFindingProjects: vi.fn<IOperatorRepository['listFindingProjects']>(async () => []),
    findFindingPage: vi.fn<IOperatorRepository['findFindingPage']>(async () => ({
      records: [], total: 0, current: 1, size: 20, hasNext: false, hasPrev: false,
    })),
  };
  const actions = {
    listSwitches: vi.fn<IOperatorActionRepository['listSwitches']>(async () => over.switches ?? [
      { id: 'stop_job', enabled: true },
      { id: 'restart_runner', enabled: true },
    ]),
    lockSwitch: vi.fn<IOperatorActionRepository['lockSwitch']>(async () => over.lockedAction ?? true),
    setSwitch: vi.fn<IOperatorActionRepository['setSwitch']>(async (_id: OperatorActionKind, _enabled: boolean) => undefined),
    create: vi.fn<IOperatorActionRepository['create']>(async () => 'action-1'),
    findPending: vi.fn<IOperatorActionRepository['findPending']>(async () => []),
    finish: vi.fn<IOperatorActionRepository['finish']>(async () => true),
    lastRestartAt: vi.fn<IOperatorActionRepository['lastRestartAt']>(async () => null),
    findPage: vi.fn<IOperatorActionRepository['findPage']>(async () => ({
      records: over.page ?? [], total: over.page?.length ?? 0, current: 1, size: 20, hasNext: false, hasPrev: false,
    })),
    purgeFinished: vi.fn<IOperatorActionRepository['purgeFinished']>(async () => 0),
  };
  const audit = { record: vi.fn(async (_entry: AuditRecordInput) => undefined) };
  const txManager = {
    run: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    getClient: () => undefined,
    isInTransaction: () => true,
  };
  const service = new OperatorService(
    repo as unknown as IOperatorRepository,
    txManager as never,
    audit as never,
    actions as unknown as IOperatorActionRepository,
  );
  return { service, repo, actions, audit, txManager };
}

describe('OperatorService.setEnabled (US-005)', () => {
  it('AC-8: an id that is no check is refused and nothing is read or written', async () => {
    const { service, repo, audit } = harness();

    await expect(service.setEnabled('no_such_check', false)).rejects.toBeInstanceOf(NotFoundAppException);

    expect(repo.lockCheck).not.toHaveBeenCalled();
    expect(repo.setEnabled).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('AC-12: a check that already is on keeps the value, writes no switch and records nothing', async () => {
    const { service, repo, audit } = harness({ locked: checkRow('job_silent', { enabled: true }) });

    const answer = await service.setEnabled('job_silent', true);

    expect(answer).toMatchObject({ id: 'job_silent', enabled: true, openFindings: 0 });
    expect(repo.setEnabled).not.toHaveBeenCalled();
    expect(repo.close).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('AC-5: a check that already is off closes nothing and records nothing', async () => {
    const { service, repo, audit } = harness({ locked: checkRow('job_silent', { enabled: false }) });

    const answer = await service.setEnabled('job_silent', false);

    expect(answer).toMatchObject({ id: 'job_silent', enabled: false });
    expect(repo.setEnabled).not.toHaveBeenCalled();
    expect(repo.findOpen).not.toHaveBeenCalled();
    expect(repo.close).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('the row the lock creates is bookkeeping, so a switch that changes nothing writes nothing counted', async () => {
    const { service, repo } = harness({ locked: checkRow('job_silent', { enabled: true }) });
    const lockCheck = repo.lockCheck.getMockImplementation();
    repo.lockCheck.mockImplementation(async (id) => {
      expect(currentBookkeepingReason()).toBe('fleet.operator-check');
      return lockCheck ? lockCheck(id) : checkRow(id);
    });

    await service.setEnabled('job_silent', true);

    expect(repo.lockCheck).toHaveBeenCalledWith('job_silent');
  });

  it('AC-2/AC-4: switching off closes the open findings as check_off and records one entry', async () => {
    const { service, repo, audit } = harness({
      locked: checkRow('job_silent', { enabled: true }),
      open: [{ id: 'f1', key: 'job_silent:j1' }],
      closed: 1,
    });

    const answer = await service.setEnabled('job_silent', false);

    expect(repo.setEnabled).toHaveBeenCalledWith('job_silent', false);
    expect(repo.close).toHaveBeenCalledWith(['f1'], expect.any(Date), 'check_off');
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record.mock.calls[0]?.[0]).toMatchObject({
      key: 'fleet.operator.check.update', resourceType: 'operator-check', resourceId: 'job_silent',
      projectId: null, summary: 'off, closed 1',
    });
    expect(answer).toMatchObject({ id: 'job_silent', enabled: false });
  });

  it('AC-1: the answer carries the open findings the check has left, not the ones the switch closed', async () => {
    const { service } = harness({
      locked: checkRow('job_silent', { enabled: true }),
      open: [{ id: 'f1', key: 'job_silent:j1' }],
      closed: 1,
      openCounts: new Map<string, number>([['job_silent', 0]]),
    });

    await expect(service.setEnabled('job_silent', false)).resolves.toMatchObject({ enabled: false, openFindings: 0 });
  });

  it('AC-7: switching on writes the switch, closes nothing and records the summary on', async () => {
    const { service, repo, audit } = harness({ locked: checkRow('job_silent', { enabled: false }) });

    const answer = await service.setEnabled('job_silent', true);

    expect(repo.setEnabled).toHaveBeenCalledWith('job_silent', true);
    expect(repo.findOpen).not.toHaveBeenCalled();
    expect(repo.close).not.toHaveBeenCalled();
    expect(audit.record.mock.calls[0]?.[0]).toMatchObject({ resourceId: 'job_silent', summary: 'on' });
    expect(answer).toMatchObject({ id: 'job_silent', enabled: true });
  });

  it('locks the check before it writes the switch, inside one transaction', async () => {
    const { service, txManager, repo } = harness({
      locked: checkRow('job_silent', { enabled: true }),
      open: [{ id: 'f1', key: 'job_silent:j1' }],
      closed: 1,
    });
    const run = vi.spyOn(txManager, 'run');

    await service.setEnabled('job_silent', false);

    expect(run).toHaveBeenCalledTimes(1);
    expect(repo.lockCheck.mock.invocationCallOrder[0]).toBeLessThan(repo.setEnabled.mock.invocationCallOrder[0]);
  });
});

describe('OperatorService actions (US-011)', () => {
  it('AC-1: the overview answers both switches in the order the repository answers them', async () => {
    const { service, actions } = harness({
      switches: [{ id: 'stop_job', enabled: false }, { id: 'restart_runner', enabled: true }],
    });

    const body = await service.overview(new Date('2027-03-01T08:00:00.000Z'));

    expect(actions.listSwitches).toHaveBeenCalledTimes(1);
    expect(body.actions).toEqual([
      { id: 'stop_job', enabled: false },
      { id: 'restart_runner', enabled: true },
    ]);
  });

  it('AC-6/AC-7: an action switched off answers off and records one audit entry with the summary off', async () => {
    const { service, actions, audit } = harness({ lockedAction: true });

    const answer = await service.setActionEnabled('stop_job', false);

    expect(actions.setSwitch).toHaveBeenCalledWith('stop_job', false);
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record.mock.calls[0]?.[0]).toMatchObject({
      key: 'fleet.operator.action.update', resourceType: 'operator-action', resourceId: 'stop_job',
      projectId: null, summary: 'off',
    });
    expect(answer).toMatchObject({ id: 'stop_job', enabled: false });
  });

  it('AC-7: switching an action on writes the switch and records the summary on', async () => {
    const { service, actions, audit } = harness({ lockedAction: false });

    const answer = await service.setActionEnabled('restart_runner', true);

    expect(actions.setSwitch).toHaveBeenCalledWith('restart_runner', true);
    expect(audit.record.mock.calls[0]?.[0]).toMatchObject({ resourceId: 'restart_runner', summary: 'on' });
    expect(answer).toMatchObject({ id: 'restart_runner', enabled: true });
  });

  it('AC-7: a switch that keeps its value writes nothing and records no entry', async () => {
    const { service, actions, audit } = harness({ lockedAction: false });

    const answer = await service.setActionEnabled('stop_job', false);

    expect(actions.lockSwitch).toHaveBeenCalledWith('stop_job');
    expect(actions.setSwitch).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
    expect(answer).toMatchObject({ id: 'stop_job', enabled: false });
  });

  it('AC-8: an id that is no action is refused before the lock is read', async () => {
    const { service, actions, audit } = harness();

    await expect(service.setActionEnabled('unknown', false)).rejects.toBeInstanceOf(NotFoundAppException);

    expect(actions.lockSwitch).not.toHaveBeenCalled();
    expect(actions.setSwitch).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('the switch row the lock creates is bookkeeping under the operator-action reason', async () => {
    const { service, actions } = harness({ lockedAction: true });
    const lockSwitch = actions.lockSwitch.getMockImplementation();
    actions.lockSwitch.mockImplementation(async (kind) => {
      expect(currentBookkeepingReason()).toBe('fleet.operator-action');
      return lockSwitch ? lockSwitch(kind) : true;
    });

    await service.setActionEnabled('stop_job', true);

    expect(actions.lockSwitch).toHaveBeenCalledWith('stop_job');
  });

  it('AC-2/AC-3: a page of actions maps each record and passes the project filter through', async () => {
    const { service, actions } = harness({ page: [stopAction()] });

    const page = await service.listActions({ projectId: 'p1' }, { current: 1, size: 20 });

    expect(actions.findPage).toHaveBeenCalledWith({ projectId: 'p1' }, { current: 1, size: 20 });
    expect(page.records[0]).toMatchObject({ id: 'action-1', kind: 'stop_job', silentSec: 1801, ignoredCancels: null });
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenAppException, ValidationAppException } from '@nathapp/nestjs-common';
import type { AppException } from '@nathapp/nestjs-common';
import { runWithActionContext } from '../../action-context/action-context';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import type { MissionItem, MissionRecord, MissionState } from './domain/mission.domain';
import { MissionPlanReader } from './mission-plan.reader';
import { MissionStartCommand } from './mission-start.command';
import { MissionsService } from './missions.service';
import { DEFAULT_PROTECTED_PATHS } from './protected-paths';

const NOW = new Date('2026-12-28T00:00:00.000Z');
const PERSON = { type: 'USER' as const, id: 'u1' };
const BODY = {
  repoId: 'r1', name: 'demo', planPath: 'docs/plan.md', model: 'provider/model', reviewModel: 'provider/reviewer',
  costCapUsd: 20,
};

/** The API's own sentences, so a missing key in either language fails here. */
const sentence = (key: string, { lang }: { lang: string }): string => {
  const catalog = JSON.parse(readFileSync(join(__dirname, `../../i18n/${lang}/fleet.json`), 'utf8')) as Record<string, unknown>;
  const value = key.split('.').slice(1).reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], catalog);
  return typeof value === 'string' ? value : key;
};

/** The mission store in memory, with a transaction that puts it back when its body throws. */
function harness(repoOver: Record<string, unknown> = {}) {
  let missions: MissionRecord[] = [];
  let items: MissionItem[] = [];
  let inTransaction = false;
  const repo = {
    id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'trunk',
    githubInstallationId: 77n, missionMerge: false, ...repoOver,
  };
  const change = (id: string, patch: Partial<MissionRecord>) => {
    missions = missions.map((m) => (m.id === id ? { ...m, ...patch } : m));
    return missions.find((m) => m.id === id) as MissionRecord;
  };
  const store = {
    create: vi.fn(async (data: Partial<MissionRecord>) => {
      const record = {
        id: 'm1', state: 'PENDING', stopReason: null, stopDetail: null, spentUsd: '0.0000', approvalRequestId: null,
        planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null, ...data,
      } as MissionRecord;
      missions = [...missions, record];
      return record;
    }),
    findById: vi.fn(async (id: string) => missions.find((m) => m.id === id) ?? null),
    lockById: vi.fn(async (id: string) => missions.find((m) => m.id === id) ?? null),
    setApprovalRequestId: vi.fn(async (id: string, approvalRequestId: string) => change(id, { approvalRequestId })),
    setState: vi.fn(async (id: string, from: MissionState[], to: MissionState, stop?: { reason: string }) => {
      if (!missions.some((m) => m.id === id && from.includes(m.state))) return false;
      change(id, { state: to, stopReason: stop?.reason ?? null });
      return true;
    }),
    phases: vi.fn(async () => []),
    checkpoints: vi.fn(async () => []),
    sumCost: vi.fn(async () => '0.0000'),
    items: vi.fn(async (missionId: string) => items.filter((item) => item.missionId === missionId)),
    answerItem: vi.fn(async (_missionId: string, itemId: string, input: { answer: string; answeredById: string }) => {
      if (!items.some((item) => item.id === itemId && item.answer === null)) return false;
      items = items.map((item) => (item.id === itemId ? { ...item, ...input } : item));
      return true;
    }),
  };
  const txManager = {
    run: vi.fn(async <T>(fn: () => Promise<T>): Promise<T> => {
      const before = { missions, items };
      inTransaction = true;
      try {
        return await fn();
      } catch (error) {
        ({ missions, items } = before);
        throw error;
      } finally {
        inTransaction = false;
      }
    }),
    isInTransaction: () => inTransaction,
  };
  const reads: boolean[] = [];
  const github = {
    mintReadOnlyToken: vi.fn(async () => { reads.push(inTransaction); return { token: 'read-only', expiresAt: NOW }; }),
    getFile: vi.fn(async (): Promise<object | null> => { reads.push(inTransaction); return { sha: 'a', size: 1, content: Buffer.from('p') }; }),
  };
  const repos = { findReviewRepo: vi.fn(async () => repo), lockById: vi.fn(async () => repo) };
  const asks = {
    open: vi.fn(async () => ({ status: 'pending', request: { id: 'ask-1' } })),
    close: vi.fn(async () => null),
  };
  const audit = { record: vi.fn(async () => undefined) };
  const activity = { record: vi.fn(async () => undefined) };
  const cancellation = { cancelled: [], requested: [], live: [], wake: [] };
  const jobs = { cancelForMissionStop: vi.fn(async () => cancellation), publishCancellation: vi.fn() };
  const threadReads: boolean[] = [];
  const threadSpecs = {
    get: vi.fn(async (_projectId: string, _threadId: string, _repoId: string, _version: string) => {
      threadReads.push(inTransaction);
      return { version: 2, sha256: 'sha-of-spec', bytes: 4, createdAt: NOW, content: 'spec' };
    }),
  };
  const permissions = { effectiveKeys: vi.fn(async () => new Set<string>(['thread.read'])) };
  const branches = { exists: vi.fn(async () => false) };
  const notices = {
    record: vi.fn(async () => undefined),
    closeOver: vi.fn(async (_missionId: string, _now?: Date): Promise<void> => undefined),
  };
  const service = new MissionsService(
    store as never, repos as never, new MissionPlanReader(github as never), asks as never, audit as never,
    activity as never, txManager as never, jobs as never, { translate: sentence } as never,
    threadSpecs as never, permissions as never, branches as never, notices as never,
  );
  return {
    service, store, asks, audit, activity, github, jobs, reads, repo, threadSpecs, threadReads, permissions, branches, notices,
    missions: () => missions,
    seed: (state: MissionState) => {
      missions = [{
        id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md',
        planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null,
        model: 'provider/model', reviewModel: null, mergeAllowed: false, costCapUsd: '20.0000', maxPhases: 50, phaseTimeoutSec: 3600,
        protectedPaths: [...DEFAULT_PROTECTED_PATHS], state, stopReason: null, stopDetail: null, spentUsd: '0.0000',
        createdByType: 'USER', createdById: 'u1', approvalRequestId: 'ask-1',
      }];
    },
    seedItem: () => {
      items = [{ id: 'i1', missionId: 'm1', phaseId: 'ph1', kind: 'question', text: 'Which?', answer: null, answeredById: null, deliveredPhase: null }];
    },
    items: () => items,
  };
}

const create = (h: ReturnType<typeof harness>, over: object = {}) => h.service.create('p1', { ...BODY, ...over }, PERSON, NOW);
const code = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => { throw new Error('expected a refusal'); }, (e: AppException) => e);
  return { status: error.getStatus(), prefix: (error as unknown as { prefix: string }).prefix, args: (error as unknown as { args: unknown }).args };
};

describe('MissionsService.create', () => {
  it('creates a PENDING mission and its approval request in one transaction', async () => {
    const h = harness();
    const { mission, approvalRequestId } = await create(h);
    expect(mission).toMatchObject({
      state: 'PENDING', branch: 'mission/demo', costCapUsd: '20.0000', maxPhases: 50, phaseTimeoutSec: 3600,
      protectedPaths: [...DEFAULT_PROTECTED_PATHS], approvalRequestId: 'ask-1',
    });
    expect(approvalRequestId).toBe('ask-1');
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ key: 'fleet.mission.create', resourceId: 'm1' }));
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'mission.created', entityType: 'mission' }));

    const failing = harness();
    failing.asks.open.mockRejectedValue(new Error('no ask'));
    await expect(create(failing)).rejects.toThrow('no ask');
    expect(failing.missions()).toEqual([]);
  });

  it('adds the caller paths to the defaults and stores the full list', async () => {
    const h = harness();
    const { mission } = await create(h, { protectedPaths: ['deploy/**'], maxPhases: 3, minutesPerPhase: 5 });
    expect(mission).toMatchObject({ protectedPaths: [...DEFAULT_PROTECTED_PATHS, 'deploy/**'], maxPhases: 3, phaseTimeoutSec: 300 });
  });

  it.each(['acp:claude', 'a b', '--json', ''])('refuses an external agent model and other bad names: %j', async (model) => {
    const h = harness();
    await expect(create(h, { model })).rejects.toBeInstanceOf(ValidationAppException);
    expect(await code(create(h, { model }))).toMatchObject({ args: { reason: 'model' } });
    expect(h.missions()).toEqual([]);
  });

  it.each<[string, object]>([
    ['name', { name: 'Demo' }],
    ['name', { name: 'a'.repeat(49) }],
    ['costCapUsd', { costCapUsd: undefined }],
    ['costCapUsd', { costCapUsd: 1001 }],
    ['costCapUsd', { costCapUsd: 0 }],
    ['maxPhases', { maxPhases: 0 }],
    ['maxPhases', { maxPhases: 201 }],
    ['minutesPerPhase', { minutesPerPhase: 4 }],
    ['minutesPerPhase', { minutesPerPhase: 241 }],
    ['protectedPaths', { protectedPaths: ['**/x'] }],
    ['protectedPaths', { protectedPaths: Array.from({ length: 51 }, (_, i) => `p${i}`) }],
    ['protectedPaths', { protectedPaths: ['p'.repeat(201)] }],
  ])('refuses a bad %s: %j', async (reason, over) => {
    const h = harness();
    expect(await code(create(h, over))).toMatchObject({ args: { reason } });
    expect(h.github.mintReadOnlyToken).not.toHaveBeenCalled();
  });

  it('refuses a plan that is not on the default branch', async () => {
    const h = harness();
    h.github.getFile.mockImplementation(async () => null);
    expect(await code(create(h))).toMatchObject({ status: 422, prefix: 'fleet.missions.planNotFound' });
    expect(h.github.getFile).toHaveBeenCalledWith('read-only', 'acme', 'app', 'docs/plan.md', 'trunk');
    expect(h.missions()).toEqual([]);
  });

  it('reads the forge before the transaction', async () => {
    const h = harness();
    await create(h);
    expect(h.reads).toEqual([false, false]);
  });

  it('AC-4 (US-003): refuses a start whose mission branch already exists on the forge', async () => {
    const h = harness();
    h.branches.exists.mockImplementation(async () => true);
    expect(await code(create(h))).toMatchObject({ status: 409, prefix: 'fleet.missions.branchExists' });
    expect(h.branches.exists).toHaveBeenCalledWith(expect.objectContaining({ owner: 'acme', name: 'app' }), 'mission/demo');
    expect(h.store.create).not.toHaveBeenCalled();
    expect(h.asks.open).not.toHaveBeenCalled();
  });

  it('AC-4 (US-003): asks about the branch for a plan from a thread too', async () => {
    const h = harness();
    h.branches.exists.mockImplementation(async () => true);
    expect(await code(create(h, { planPath: undefined, planThread: { threadId: 't1', version: 2 } })))
      .toMatchObject({ status: 409, prefix: 'fleet.missions.branchExists' });
    expect(h.branches.exists).toHaveBeenCalledWith(expect.objectContaining({ owner: 'acme', name: 'app' }), 'mission/demo');
    expect(h.store.create).not.toHaveBeenCalled();
  });

  it('does not take a forge that cannot answer for a plan that exists', async () => {
    const h = harness();
    h.github.getFile.mockRejectedValue(new RepoCheckException('provider_unreachable'));
    expect(await code(create(h))).toMatchObject({ status: 503, prefix: 'fleet.missions.planUnreadable' });
    expect(h.missions()).toEqual([]);
  });

  it.each(['/etc/plan.md', '../plan.md', 'docs/../plan.md', 'docs//plan.md', 'docs\\plan.md', 'docs/plan\n.md', '-plan.md',
    '.github/workflows/plan.md', '.Nax/config.json', 'deploy/plan.md'])(
    'refuses a plan path that leaves the repository or lies in a protected path: %j', async (planPath) => {
      const h = harness();
      const refusal = create(h, { planPath, protectedPaths: ['deploy'] });
      expect(await code(refusal)).toMatchObject({ args: { reason: 'planPath' } });
      expect(h.github.getFile).not.toHaveBeenCalled();
    });

  it('refuses a GitLab repository before anything is written', async () => {
    const h = harness({ provider: 'gitlab', githubInstallationId: null });
    expect(await code(create(h))).toMatchObject({ prefix: 'fleet.missions.githubOnly' });
    expect(h.store.create).not.toHaveBeenCalled();
    expect(h.asks.open).not.toHaveBeenCalled();
  });

  it('refuses a repository of another project', async () => {
    const h = harness({ projectId: 'p2' });
    expect(await code(create(h))).toMatchObject({ status: 404, prefix: 'fleet.missions.repoNotFound' });
  });

  it('copies the repository merge setting into the mission and approval terms', async () => {
    const h = harness({ missionMerge: true });
    const { mission } = await create(h);
    expect(mission.mergeAllowed).toBe(true);
    const [ask] = h.asks.open.mock.calls[0] as unknown as [{ input: Record<string, unknown> }];
    expect(ask.input.kodaMayMerge).toBe(true);
    h.repo.missionMerge = false;
    expect((await h.service.get('p1', mission.id)).mergeAllowed).toBe(true);
  });

  it('the approval shows the terms of the mission', async () => {
    const h = harness();
    await create(h, { protectedPaths: ['deploy/**'] });
    const [ask] = h.asks.open.mock.calls[0] as unknown as [{ key: string; component: string; onBehalfOf: unknown; input: unknown }];
    expect(ask).toMatchObject({ key: 'fleet.mission.start', component: 'mission', onBehalfOf: PERSON });
    const command = new MissionStartCommand(h.store as never, h.audit as never, h.activity as never);
    const details = await command.details({ input: command.parse(ask.input) } as never);
    expect(details).toEqual({
      kind: 'mission', missionId: 'm1', state: 'PENDING', repository: 'acme/app', branch: 'mission/demo',
      planPath: 'docs/plan.md', planThread: null, model: 'provider/model', reviewModel: 'provider/reviewer',
      costCapUsd: '20.0000', maxPhases: 50, minutesPerPhase: 60,
      protectedPaths: [...DEFAULT_PROTECTED_PATHS, 'deploy/**'],
      gatesRunOnRunnerHostOutsideSandbox: true, onePhaseCanOvershootCostCap: true, kodaMayMerge: false,
      planNotice: {
        en: 'The plan is read from the repository in every phase, so later edits of the plan change what is built.',
        zh: '每个阶段都会从仓库重新读取计划，因此之后对计划的修改会改变构建内容。',
      },
    });
    // The request's own input holds the same, so every client that shows it shows the terms.
    expect(ask.input).toMatchObject({ repository: 'acme/app', costCapUsd: '20.0000', gatesRunOnRunnerHostOutsideSandbox: true });
  });
});

describe('MissionsService.create from a thread', () => {
  const FROM_THREAD = { planPath: undefined, planThread: { threadId: 't1', version: 2 } };

  it('AC-11: refuses a creator without thread.read and reads no spec version', async () => {
    const h = harness();
    h.permissions.effectiveKeys.mockImplementation(async () => new Set<string>());
    expect(await code(create(h, FROM_THREAD))).toMatchObject({ status: 403, prefix: 'permissions' });
    expect(h.threadSpecs.get).not.toHaveBeenCalled();
    expect(h.missions()).toEqual([]);
  });

  it('AC-12: reads the version outside the transaction instead of the default branch plan', async () => {
    const h = harness();
    const { mission } = await create(h, FROM_THREAD);
    expect(h.threadSpecs.get).toHaveBeenCalledWith('p1', 't1', 'r1', '2');
    expect(h.github.getFile).not.toHaveBeenCalled();
    expect(h.threadReads).toEqual([false]);
    expect(h.store.create).toHaveBeenCalledWith(expect.objectContaining({
      planPath: 'docs/mission/demo/plan.md', planThreadId: 't1', planThreadVersion: 2,
      planSha256: 'sha-of-spec', planText: 'spec',
    }));
    expect(mission).toMatchObject({ planPath: 'docs/mission/demo/plan.md', planThreadId: 't1', planThreadVersion: 2 });
    const [ask] = h.asks.open.mock.calls[0] as unknown as [{ input: Record<string, unknown> }];
    expect(ask.input.planThread).toEqual({ threadId: 't1', version: 2, sha256: 'sha-of-spec' });
  });
});

describe('MissionsService states', () => {
  const act = {
    pause: (h: ReturnType<typeof harness>) => h.service.pause('p1', 'm1', PERSON),
    resume: (h: ReturnType<typeof harness>) => h.service.resume('p1', 'm1', PERSON),
    stop: (h: ReturnType<typeof harness>) => h.service.stop('p1', 'm1', PERSON, NOW),
  };
  const allowed: Record<keyof typeof act, Partial<Record<MissionState, MissionState>>> = {
    pause: { RUNNING: 'PAUSED' },
    resume: { PAUSED: 'RUNNING' },
    stop: { PENDING: 'STOPPED', RUNNING: 'STOPPED', PAUSED: 'STOPPED' },
  };
  const states: MissionState[] = ['PENDING', 'RUNNING', 'PAUSED', 'STOPPED', 'COMPLETED'];
  const cases = (Object.keys(act) as (keyof typeof act)[]).flatMap((verb) => states.map((state) => [verb, state] as const));

  it.each(cases)('pause, resume and stop follow the states: %s from %s', async (verb, state) => {
    const h = harness();
    h.seed(state);
    const to = allowed[verb][state];
    if (to === undefined) {
      expect(await code(act[verb](h))).toMatchObject({ status: 409, prefix: 'fleet.missions.state', args: { state } });
      expect(h.missions()[0].state).toBe(state);
      expect(h.jobs.cancelForMissionStop).not.toHaveBeenCalled();
      return;
    }
    expect((await act[verb](h)).state).toBe(to);
    const action = { pause: 'mission.paused', resume: 'mission.resumed', stop: 'mission.stopped' }[verb];
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({ action }));
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ key: 'fleet.mission.steer' }));
  });

  it('a stop cancels the live job, closes the ask and publishes after the commit', async () => {
    const h = harness();
    h.seed('RUNNING');
    await act.stop(h);
    expect(h.missions()[0].stopReason).toBe('stopped_by_person');
    expect(h.jobs.cancelForMissionStop).toHaveBeenCalledWith('m1', PERSON, NOW);
    expect(h.asks.close).toHaveBeenCalledWith('ask-1', { status: 'cancelled', reason: 'mission_stopped' }, NOW);
    expect(h.jobs.publishCancellation).toHaveBeenCalled();
  });

  it('answers 404 for a mission of another project', async () => {
    const h = harness();
    h.seed('RUNNING');
    expect(await code(h.service.pause('p2', 'm1', PERSON))).toMatchObject({ status: 404, prefix: 'fleet.missions.notFound' });
  });

  it('AC-9 (US-004): a resume rejects with the error the notice close throws, and the mission stays PAUSED', async () => {
    const h = harness();
    h.seed('PAUSED');
    h.notices.closeOver.mockRejectedValue(new Error('the notice store is down'));

    await expect(act.resume(h)).rejects.toThrow('the notice store is down');

    expect(h.notices.closeOver).toHaveBeenCalledWith('m1');
    // One transaction: the state change it wrote is rolled back with it.
    expect(h.missions()[0].state).toBe('PAUSED');
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('US-004: a resume, a stop and an answer each close the notices over in their transaction', async () => {
    const paused = harness();
    paused.seed('PAUSED');
    await paused.service.resume('p1', 'm1', PERSON);
    expect(paused.notices.closeOver).toHaveBeenCalledWith('m1');

    const stopped = harness();
    stopped.seed('RUNNING');
    await stopped.service.stop('p1', 'm1', PERSON, NOW);
    expect(stopped.notices.closeOver).toHaveBeenCalledWith('m1', NOW);

    const answered = harness();
    answered.seed('RUNNING');
    answered.seedItem();
    await answered.service.answer('p1', 'm1', 'i1', 'The first', PERSON);
    expect(answered.notices.closeOver).toHaveBeenCalledWith('m1');
  });
});

describe('MissionsService.answer', () => {
  const answer = (h: ReturnType<typeof harness>, actor: { type: 'USER' | 'AGENT'; id: string } = PERSON, itemId = 'i1') =>
    runWithActionContext(
      { actor, origin: 'rest', correlationId: 'c1', approval: { requiredMode: 'none', satisfiedBy: 'none' } } as never,
      () => h.service.answer('p1', 'm1', itemId, 'The first', actor),
    );

  it.each<MissionState>(['STOPPED', 'COMPLETED'])('refuses an answer on a %s mission', async (state) => {
    const h = harness();
    h.seed(state);
    h.seedItem();
    expect(await code(h.service.answer('p1', 'm1', 'i1', 'late', PERSON)))
      .toMatchObject({ status: 409, prefix: 'fleet.missions.state', args: { state } });
    expect(h.items()[0].answer).toBeNull();
  });

  it.each<MissionState>(['PENDING', 'PAUSED'])('takes an answer on a %s mission', async (state) => {
    const h = harness();
    h.seed(state);
    h.seedItem();
    expect(await h.service.answer('p1', 'm1', 'i1', 'now', PERSON)).toMatchObject({ answer: 'now' });
  });

  it('an answer can be given once and by a person only', async () => {
    const h = harness();
    h.seed('RUNNING');
    h.seedItem();
    await expect(answer(h, { type: 'AGENT', id: 'a1' })).rejects.toBeInstanceOf(ForbiddenAppException);
    expect(h.items()[0].answer).toBeNull();

    expect(await answer(h)).toMatchObject({ id: 'i1', answer: 'The first', answeredById: 'u1' });
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'mission.answered' }));
    expect(await code(answer(h))).toMatchObject({ status: 409, prefix: 'fleet.missions.answered' });
    expect(await code(answer(h, PERSON, 'other'))).toMatchObject({ status: 404, prefix: 'fleet.missions.itemNotFound' });
  });

  it.each(['', '   ', 'a'.repeat(4001), 'a\u0000b'])('refuses an answer that is empty, too long or has a NUL', async (text) => {
    const h = harness();
    h.seed('RUNNING');
    h.seedItem();
    expect(await code(h.service.answer('p1', 'm1', 'i1', text, PERSON))).toMatchObject({ args: { reason: 'answer' } });
  });
});

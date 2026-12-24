import { WorkspaceThreadsService } from './workspace-threads.service';
import type { AgentPrincipal, UserPrincipal } from '../../auth/principal/koda-principal.types';
import { ForbiddenAppException } from '@nathapp/nestjs-common';
import type { PermissionService } from '../../permissions/permission.service';
import type { PermissionDecision } from '../../permissions/permissions.types';
import type { ChatThreadRepository } from './domain/chat-thread.domain';
import type { IFleetRepoRepository } from '../repos/domain/fleet-repo.domain';
import type { SkillsService } from '../../skills/skills.service';
import type { ProjectsService } from '../../projects/projects.service';
import type { ProjectAccessService } from '../../projects/project-access.service';
import type { IFleetConfig } from '../../config/fleet.config';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { FleetCommandType } from '../../common/enums';
import { AfterCommitService } from '../../permissions/after-commit.service';
import { Logger } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Mock } from 'vitest';

describe('WorkspaceThreadsService.get queued turn', () => {
  it('AC-8: returns the computed verdict for a queued active job', async () => {
    const thread = { id: 't1', projectId: 'p1', activeJob: { id: 'j1', state: 'QUEUED' } };
    const verdict = { jobId: 'j1', queuedAt: new Date('2026-10-15T12:00:00.000Z'), verdict: 'no_fit' as const, reasons: [] };
    const threads = {
      get: vi.fn().mockResolvedValue(thread), sendRefusalOf: vi.fn().mockResolvedValue(null),
      handoff: vi.fn().mockResolvedValue({ plan: null, run: null }), pendingActions: vi.fn().mockResolvedValue([]),
      movable: vi.fn().mockResolvedValue(false),
      publishPrSupported: vi.fn().mockResolvedValue(null),
    };
    const placement = { queuedVerdict: vi.fn().mockResolvedValue(verdict) };
    const service = new WorkspaceThreadsService(threads as never, {} as never, {} as never,
      { threadsEnabled: true, jobQueuedWarnSec: 60 } as never, {} as never, {} as never, {} as never,
      {} as never, new AfterCommitService(), placement as never);
    expect((await service.get('u1', 't1')).queuedTurn).toBe(verdict);
    expect(placement.queuedVerdict).toHaveBeenCalledWith('j1', expect.any(Date), 60);
  });
});

const allow = (): PermissionDecision => ({ allowed: true, reason: 'granted' });
const deny = (reason: PermissionDecision['reason'] = 'not-granted'): PermissionDecision => ({ allowed: false, reason });

/**
 * US-003: the home project is chosen by the `thread.create` key (`canHost`), not by the CASL
 * `CREATE FleetJob` ability, and an agent's default home skips a project it is not on the roster of.
 */
describe('workspace home project creation', () => {
  const a = { id: 'a', slug: 'a', name: 'A', createdAt: new Date(1000) };
  const b = { id: 'b', slug: 'b', name: 'B', createdAt: new Date(2000) };
  let principal: UserPrincipal;
  let roles: Record<string, string | null>;
  /** Projects whose `thread.create` the stub refuses. */
  let refused: Set<string>;
  /** Projects whose roster does not carry the agent the stub is asked about. */
  let offRoster: Set<string>;
  let reachable: typeof a[];
  let anchors: Set<string>;
  let config: { threadsEnabled: boolean };
  let create: ReturnType<typeof vi.fn>;
  let can: ReturnType<typeof vi.fn>;
  let resolveMembership: ReturnType<typeof vi.fn>;
  let service: WorkspaceThreadsService;
  let snapshot: ReturnType<typeof vi.fn>;
  /** #399, US-001: the misfit of the runner that got furthest, or null when some runner can host the thread. */
  let served: Mock<(need: unknown) => Promise<unknown>>;
  const input = { title: 't', backend: { kind: 'native' as const } };

  /** `resolveMembership`'s refusal for an agent that is not on the project's roster. */
  const resolveMembershipFor = (id: string): Promise<string | null> => offRoster.has(id)
    ? Promise.reject(new ForbiddenAppException({}, 'projects')) : Promise.resolve(null);

  beforeEach(() => {
    principal = { actorType: 'user', id: 'u', role: 'MEMBER', email: 'u@example.com', name: 'Test', blacklisted: false, revoked: false, authorities: [] };
    roles = { a: 'DEVELOPER', b: 'DEVELOPER' }; refused = new Set(); offRoster = new Set(); reachable = [b, a]; anchors = new Set(['a', 'b']); config = { threadsEnabled: true };
    create = vi.fn(async (value) => ({ id: 'thread', ...value })); snapshot = vi.fn(async () => []); served = vi.fn(async () => null);
    // US-003: the host decision is the `thread.create` key; a project listed in `refused` lacks it.
    can = vi.fn(async (_principal: unknown, _key: string, ctx?: { projectId?: string }) => (refused.has(ctx?.projectId ?? '') ? deny() : allow()));
    resolveMembership = vi.fn(resolveMembershipFor);
    service = new WorkspaceThreadsService(
      { create, threadServeMisfit: (need: unknown) => served(need) } as unknown as ChatThreadRepository,
      { findAnchor: vi.fn(async (id: string) => anchors.has(id) ? { id: 'repo' } : null) } as unknown as IFleetRepoRepository,
      { snapshotForProject: snapshot } as unknown as SkillsService,
      config as IFleetConfig,
      { findAllForPrincipal: vi.fn(async () => reachable) } as unknown as ProjectsService,
      { findMembershipRole: vi.fn(async (id: string) => roles[id] ?? null), resolveMembership } as unknown as ProjectAccessService,
      { can } as unknown as PermissionService,
      {} as never,
      new AfterCommitService(), {} as never,
    );
  });

  it('previews the first eligible home with no creation side effects and rechecks eligibility', async () => {
    refused.add('a');
    expect(await service.defaultHome(principal)).toEqual({ slug: 'b', name: 'B' });
    expect(create).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    anchors.clear();
    await expect(service.defaultHome(principal)).rejects.toMatchObject({ prefix: 'threads.noDefaultHome' });
    config.threadsEnabled = false;
    await expect(service.defaultHome(principal)).rejects.toMatchObject({ prefix: 'threads.disabled' });
  });

  it('#399: refuses a WORKSPACE thread whose backend no enabled runner offers, before any write', async () => {
    served.mockResolvedValue('thread_backend');
    await expect(service.create(principal, { title: 't', backend: { kind: 'native', model: 'nobody/offers-this' } }))
      .rejects.toMatchObject({ code: 409, prefix: 'threads.backendUnavailable', args: { field: 'backend.model', value: 'nobody/offers-this' } });
    expect(create).not.toHaveBeenCalled();
  });

  it('US-001: judges a WORKSPACE thread by its own kind and mode', async () => {
    served.mockResolvedValue(null);
    await service.create(principal, { title: 't', backend: { kind: 'native', model: 'm1' } });
    expect(served).toHaveBeenCalledWith({ backend: { kind: 'native', model: 'm1' }, kind: 'WORKSPACE', mode: 'read' });
  });

  it('US-001: refuses a WORKSPACE thread no runner can host, naming the kind cause', async () => {
    served.mockResolvedValue('workspace_threads');
    await expect(service.create(principal, { title: 't', backend: { kind: 'native', model: 'm1' } }))
      .rejects.toMatchObject({ code: 409, prefix: 'threads.workspaceThreadsUnavailable' });
    expect(create).not.toHaveBeenCalled();
  });

  it('AC-4: Automatic chooses a member hostable project and persists a workspace thread', async () => {
    expect(await service.create(principal, input)).toMatchObject({ kind: 'WORKSPACE', projectId: 'a', homeProject: { slug: 'a', name: 'A' } });
    expect(create).toHaveBeenCalledWith({ kind: 'WORKSPACE', projectId: 'a', repoId: null, feature: null, baseRef: null, title: 't', createdById: 'u', backend: input.backend, skills: [], maxCostUsd: '10', ticketId: null });
    expect(snapshot).toHaveBeenCalledWith('a');
  });
  it('AC-8: skips projects without repos', async () => { anchors.delete('a'); expect(await service.create(principal, input)).toMatchObject({ projectId: 'b' }); });
  it('AC-9: skips a project whose thread.create key is refused', async () => { refused.add('a'); expect(await service.create(principal, input)).toMatchObject({ projectId: 'b' }); });
  it('AC-1: user automatic home requires actual membership', async () => { principal.role = 'ADMIN'; roles = {}; await expect(service.create(principal, input)).rejects.toMatchObject({ prefix: 'threads.noDefaultHome', httpStatus: 409 }); expect(create).not.toHaveBeenCalled(); });
  it('AC-11: explicit home whose thread.create key is refused answers 403 permissions', async () => { refused.add('a'); await expect(service.create(principal, { ...input, homeProject: 'a' })).rejects.toMatchObject({ prefix: 'permissions', httpStatus: 403 }); expect(create).not.toHaveBeenCalled(); });
  it('AC-3: explicit home needs a repo', async () => { anchors.delete('a'); await expect(service.create(principal, { ...input, homeProject: 'a' })).rejects.toMatchObject({ prefix: 'threads.homeNoRepo', httpStatus: 409 }); });
  it.each(['AC-13', 'AC-14'])('%s: unreachable and unknown homes are identical', async () => { reachable = [b]; await expect(service.create(principal, { ...input, homeProject: 'a' })).rejects.toMatchObject({ prefix: 'projects', httpStatus: 404 }); });
  it('AC-15: kill switch precedes validation', async () => { config.threadsEnabled = false; await expect(service.create(principal, { ...input, kind: 'PROJECT' })).rejects.toMatchObject({ prefix: 'threads.disabled', httpStatus: 409 }); });
  it('breaks createdAt ties by id', async () => { reachable = [b, { ...a, createdAt: b.createdAt }]; expect(await service.create(principal, input)).toMatchObject({ projectId: 'a' }); });
  it('explicit admin home need not have a membership row', async () => { principal.role = 'ADMIN'; roles = {}; expect(await service.create(principal, { ...input, homeProject: 'b' })).toMatchObject({ projectId: 'b' }); });

  it('AC-5: localizes workspace home errors while retaining the project-thread repo error', () => {
    const en = JSON.parse(readFileSync(join(__dirname, '../../i18n/en/threads.json'), 'utf8')) as Record<string, Record<string, string>>;
    const zh = JSON.parse(readFileSync(join(__dirname, '../../i18n/zh/threads.json'), 'utf8')) as Record<string, Record<string, string>>;
    for (const key of ['homeNoRepo', 'noDefaultHome', 'noFleetRepo']) {
      expect(en[key]?.['409']).toBeTruthy();
      expect(zh[key]?.['409']).toBeTruthy();
    }
    expect(en.noDefaultHome?.['409']).toBe('No project you are a member of has a repository, so Automatic cannot pick a home project. Choose one.');
  });

  describe('US-003 default home selection', () => {
    /** US-003 AC-10: p1 is reachable but its `thread.create` is refused; p2 has it, and both have an anchor. */
    it('AC-10: homes the thread in the first reachable project whose thread.create key is allowed', async () => {
      refused.add('a');

      const thread = await service.create(principal, input);

      expect(thread).toMatchObject({ projectId: 'b', homeProject: { slug: 'b', name: 'B' } });
      // The host decision is the key, in each candidate project, oldest first.
      expect(can.mock.calls.map((call) => [call[1], call[2]])).toEqual([
        ['thread.create', { projectId: 'a' }],
        ['thread.create', { projectId: 'b' }],
      ]);
    });

    it('homes an agent in a project it is rostered in, skipping one it is not', async () => {
      const agent: AgentPrincipal = { actorType: 'agent', id: 'ag', slug: 'ag', status: 'ACTIVE', capabilities: [], name: 'Test', blacklisted: false, revoked: false, authorities: [] };
      // An agent's reach can cover a project its roster does not (a `projectId`-null binding, or
      // scoping off): the membership resolve throws `projects` there and the loop skips that project,
      // even though its `thread.create` key is held.
      offRoster.add('a');

      expect(await service.create(agent, input)).toMatchObject({ projectId: 'b' });
      expect(resolveMembership.mock.calls).toEqual([['a', agent], ['b', agent]]);
      // The skip came from the roster, not from the key: nothing asked `thread.create` in `a`.
      expect(can.mock.calls.map((call) => call[2])).toEqual([{ projectId: 'b' }]);
      // A user keeps the legacy `ProjectMember` read instead.
      expect(roles).toEqual({ a: 'DEVELOPER', b: 'DEVELOPER' });
    });

    it('AC-2: agent automatic home fails when no reachable project hosts the thread', async () => {
      const agent: AgentPrincipal = { actorType: 'agent', id: 'ag', slug: 'ag', status: 'ACTIVE', capabilities: [], name: 'Test', blacklisted: false, revoked: false, authorities: [] };
      refused.add('a'); refused.add('b');

      await expect(service.create(agent, input)).rejects.toMatchObject({ prefix: 'threads.noDefaultHome', httpStatus: 409 });
      expect(create).not.toHaveBeenCalled();
    });
  });
});

/**
 * US-004: every read, cap write and command goes through the workspace scope, so the HTTP layer never
 * names a project (1d-D2 creator-only, 1d-D10 thread scope).
 *
 * US-003 adds the service-level half of the four S routes: each loads the caller's own thread, then
 * asks the project key of the thread's home project with the thread's creator as the resource.
 */
describe('workspace read, cap and command scope', () => {
  const record = {
    id: 't1', kind: 'WORKSPACE' as const, projectId: 'p1', createdById: 'u',
    homeProject: { slug: 'web', name: 'Web' }, maxCostUsd: '5',
  };
  let repository: Record<'list' | 'get' | 'sendRefusalOf' | 'handoff' | 'pendingActions' | 'publishPrSupported' | 'movable' | 'messages' | 'updateCap' | 'command' | 'unstartedTurnJob', ReturnType<typeof vi.fn>>;
  let can: ReturnType<typeof vi.fn>;
  let config: { threadsEnabled: boolean };
  let principal: UserPrincipal;
  let service: WorkspaceThreadsService;

  beforeEach(() => {
    repository = {
      list: vi.fn(async () => [record]), get: vi.fn(async () => record), sendRefusalOf: vi.fn(async () => null),
      handoff: vi.fn(async () => ({ plan: null, run: null })), pendingActions: vi.fn(async () => []),
      movable: vi.fn().mockResolvedValue(false),
      publishPrSupported: vi.fn(async () => false),
      messages: vi.fn(async () => [{ id: 'm1', seq: 1 }]),
      updateCap: vi.fn(async () => record), command: vi.fn(async () => undefined), unstartedTurnJob: vi.fn(async () => null),
    };
    config = { threadsEnabled: true };
    can = vi.fn(async () => allow());
    principal = { actorType: 'user', id: 'u', role: 'MEMBER', email: 'u@example.com', name: 'Test', blacklisted: false, revoked: false, authorities: [] };
    service = new WorkspaceThreadsService(
      repository as unknown as ChatThreadRepository,
      {} as IFleetRepoRepository, {} as SkillsService, config as IFleetConfig, {} as ProjectsService,
      {} as ProjectAccessService, { can } as unknown as PermissionService, {} as never, new AfterCommitService(), {} as never,
    );
  });

  it('AC-1/AC-3: lists through the workspace scope and reports the kill switch', async () => {
    await expect(service.list('u', 'ACTIVE', 20, 20)).resolves.toEqual({ items: [record], threadsEnabled: true });
    expect(repository.list).toHaveBeenCalledWith({ kind: 'workspace', userId: 'u' }, 'ACTIVE', 20, 20);
  });

  it('AC-5: reads the owned thread with its send refusal and handoff', async () => {
    await expect(service.get('u', 't1')).resolves.toEqual({ ...record, sendRefusal: null, handoff: { plan: null, run: null }, pendingActions: [], queuedTurn: null, publishPrSupported: false, movable: false, ticketOpenPr: false });
    expect(repository.get).toHaveBeenCalledWith({ kind: 'workspace', userId: 'u' }, 't1');
    // The send refusal is judged against the thread's home project.
    expect(repository.sendRefusalOf).toHaveBeenCalledWith('p1', record);
    expect(repository.handoff).not.toHaveBeenCalled();
  });

  /** ticket-spec-step US-002: a WORKSPACE thread never takes a ticket, so its detail never reports an open PR. */
  it('US-002 AC-9: the workspace detail answers ticketOpenPr false', async () => {
    const thread = await service.get('u', 't1');
    expect(thread.ticketOpenPr).toBe(false);
  });

  it('US-004 AC-4: the workspace detail answers the repository\'s pending actions of that thread, unchanged', async () => {
    const action = {
      id: 'ap1', approvalId: 'ap1', tool: 'koda_add_comment', preview: 'Add a comment to KODA-1 "Fix login":\n\nhello',
      projectSlug: 'ops', expiresAt: new Date('2026-10-24T09:00:00.000Z'), createdAt: new Date('2026-10-23T09:00:00.000Z'),
    };
    repository.pendingActions.mockResolvedValue([action]);

    const thread = await service.get('u', 't1');

    expect(thread.pendingActions).toEqual([action]);
    // M1: the read is fenced by the caller's scope, never a bare thread id.
    expect(repository.pendingActions).toHaveBeenCalledWith({ kind: 'workspace', userId: 'u' }, 't1');
  });

  it('AC-4/AC-6: a miss through the workspace scope answers 404 threads.notFound', async () => {
    repository.get.mockResolvedValue(null);
    await expect(service.get('u', 't1')).rejects.toMatchObject({ prefix: 'threads.notFound', httpStatus: 404 });
    expect(repository.handoff).not.toHaveBeenCalled();
  });

  it('AC-7/AC-8: reads the owned thread before its messages and refuses a miss', async () => {
    await expect(service.messages('u', 't1', 3, 100)).resolves.toEqual({ items: [{ id: 'm1', seq: 1 }] });
    expect(repository.get).toHaveBeenCalledWith({ kind: 'workspace', userId: 'u' }, 't1');
    expect(repository.messages).toHaveBeenCalledWith('t1', 3, 100);
    repository.get.mockResolvedValue(null);
    await expect(service.messages('u', 't1', 0, 100)).rejects.toMatchObject({ prefix: 'threads.notFound', httpStatus: 404 });
    expect(repository.messages).toHaveBeenCalledTimes(1);
  });

  it('AC-13: writes the cap through the workspace scope and answers the home project', async () => {
    const updated = { ...record, maxCostUsd: '7', homeProject: undefined };
    repository.updateCap.mockResolvedValue(updated);
    const result = await service.updateCap(principal, 't1', 7);
    expect(repository.updateCap).toHaveBeenCalledWith({ kind: 'workspace', userId: 'u' }, 't1', 'u', '7');
    expect(result).toEqual({ ...updated, homeProject: { slug: 'web', name: 'Web' } });
    expect(result).not.toBe(updated);
  });

  it('refuses a cap outside the shared bounds before touching the repository', async () => {
    await expect(service.updateCap(principal, 't1', 0)).rejects.toMatchObject({ prefix: 'threads.input', httpStatus: 400 });
    expect(repository.updateCap).not.toHaveBeenCalled();
    expect(repository.get).not.toHaveBeenCalled();
  });

  it('AC-14/AC-15: queues stop and end-session through the workspace scope', async () => {
    await service.stop(principal, 't1');
    await service.endSession(principal, 't1');
    expect(repository.command).toHaveBeenNthCalledWith(1, { kind: 'workspace', userId: 'u' }, 't1', 'u', FleetCommandType.THREAD_STOP_TURN, {});
    expect(repository.command).toHaveBeenNthCalledWith(2, { kind: 'workspace', userId: 'u' }, 't1', 'u', FleetCommandType.THREAD_CLOSE, {});
  });

  it('AC-5: a confirmed workspace stop delegates to the repository with the expected job and turn', async () => {
    await service.stop(principal, 't1', 'j1', 'turn1');

    expect(repository.command).toHaveBeenCalledExactlyOnceWith({ kind: 'workspace', userId: 'u' }, 't1', 'u',
      FleetCommandType.THREAD_STOP_TURN, { expectedTurnId: 'turn1' }, false, 'j1');
  });

  it('AC-6: a confirmed workspace stop never cancels an unstarted replacement turn', async () => {
    repository.unstartedTurnJob.mockResolvedValue({ jobId: 'j9', projectId: 'p1' });

    await service.stop(principal, 't1', 'j1', 'turn1');

    expect(repository.unstartedTurnJob).not.toHaveBeenCalled();
  });

  it('AC-7: a plain workspace stop still asks for an unstarted turn to cancel', async () => {
    repository.unstartedTurnJob.mockResolvedValue(null);

    await service.stop(principal, 't1');

    expect(repository.unstartedTurnJob).toHaveBeenCalledExactlyOnceWith({ kind: 'workspace', userId: 'u' }, 't1', 'u');
    expect(repository.command).toHaveBeenCalledExactlyOnceWith({ kind: 'workspace', userId: 'u' }, 't1', 'u',
      FleetCommandType.THREAD_STOP_TURN, {});
  });

  it('propagates the repository session refusal of a command', async () => {
    repository.command.mockRejectedValue(new ConflictAppException({}, 'threads.noSession'));
    await expect(service.endSession(principal, 't1')).rejects.toMatchObject({ prefix: 'threads.noSession', httpStatus: 409 });
  });

  it('answers a question through the workspace scope after validating the body', async () => {
    await service.answer(principal, 't1', { requestId: 'q1', text: 'yes' });
    expect(repository.command).toHaveBeenCalledWith({ kind: 'workspace', userId: 'u' }, 't1', 'u', FleetCommandType.THREAD_ANSWER, { requestId: 'q1', text: 'yes' });
    await expect(service.answer(principal, 't1', { requestId: 'q1', text: '' })).rejects.toMatchObject({ prefix: 'threads.input', httpStatus: 400 });
    expect(repository.command).toHaveBeenCalledTimes(1);
  });

  /** US-003: the four S routes ask their key in the thread's home project, on the thread's creator. */
  const S_ROUTES: ReadonlyArray<{ key: string; run: (service: WorkspaceThreadsService, principal: UserPrincipal) => Promise<unknown> }> = [
    { key: 'thread.cap.update', run: (threads, who) => threads.updateCap(who, 't1', 7) },
    { key: 'thread.stop', run: (threads, who) => threads.stop(who, 't1') },
    { key: 'thread.end-session', run: (threads, who) => threads.endSession(who, 't1') },
    { key: 'thread.answer', run: (threads, who) => threads.answer(who, 't1', { requestId: 'q1', text: 'yes' }) },
  ];

  it.each(S_ROUTES)('AC-7/AC-8: $key is asked of the thread\'s home project with its creator as the resource', async ({ key, run }) => {
    await run(service, principal);

    expect(can).toHaveBeenCalledWith(principal, key, {
      projectId: 'p1',
      resource: { createdBy: { type: 'USER', id: 'u' } },
    });
  });

  it.each(S_ROUTES)('AC-7/AC-8: $key is refused with 403 permissions when the key is not held', async ({ key, run }) => {
    can.mockResolvedValue(deny());

    await expect(run(service, principal)).rejects.toMatchObject({ prefix: 'permissions', httpStatus: 403 });
    expect(repository.updateCap).not.toHaveBeenCalled();
    expect(repository.command).not.toHaveBeenCalled();
  });

  it('passes an agent creator as the AGENT principal in the key resource', async () => {
    repository.get.mockResolvedValue({ ...record, createdById: 'ag', createdByType: 'AGENT' });
    const agent: AgentPrincipal = { actorType: 'agent', id: 'ag', slug: 'ag', status: 'ACTIVE', capabilities: [], name: 'Test', blacklisted: false, revoked: false, authorities: [] };

    await service.stop(agent, 't1');

    expect(can).toHaveBeenCalledWith(agent, 'thread.stop', {
      projectId: 'p1',
      resource: { createdBy: { type: 'AGENT', id: 'ag' } },
    });
    expect(repository.command).toHaveBeenCalledWith({ kind: 'workspace', userId: 'ag' }, 't1', 'ag', FleetCommandType.THREAD_STOP_TURN, {});
  });

  it('answers 404 for a thread the caller does not own before asking the key', async () => {
    repository.get.mockResolvedValue(null);

    for (const { run } of S_ROUTES) {
      await expect(run(service, principal)).rejects.toMatchObject({ prefix: 'threads.notFound', httpStatus: 404 });
    }
    expect(can).not.toHaveBeenCalled();
  });

  describe('archive cancel commit boundary', () => {
    let afterCommit: AfterCommitService;
    let cancel: ReturnType<typeof vi.fn>;
    let archiveService: WorkspaceThreadsService;
    let archiveRepository: Record<string, ReturnType<typeof vi.fn>>;

    beforeEach(() => {
      afterCommit = new AfterCommitService();
      cancel = vi.fn(async () => undefined);
      archiveRepository = { get: vi.fn(async () => record), archive: vi.fn(async () => 'j1') };
      archiveService = new WorkspaceThreadsService(
        archiveRepository as unknown as ChatThreadRepository, {} as IFleetRepoRepository, {} as SkillsService,
        { threadsEnabled: true } as IFleetConfig, {} as ProjectsService, {} as ProjectAccessService,
        {} as PermissionService, { cancel } as never, afterCommit, {} as never,
      );
    });

    it('AC-8: defers cancellation until after the commit scope callback returns', async () => {
      const order: string[] = [];
      cancel.mockImplementation(async () => { order.push('cancel'); });
      await afterCommit.scope(async () => {
        await archiveService.archive(principal, 't1');
        order.push('scope');
        expect(order).toEqual(['scope']);
      });
      expect(order).toEqual(['scope', 'cancel']);
      expect(cancel).toHaveBeenCalledWith('u', 'p1', 'j1', true);
    });

    it('AC-10: logs a deferred cancellation failure without rejecting the committed archive', async () => {
      const warning = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      cancel.mockRejectedValue(new Error('offline'));
      await expect(afterCommit.scope(() => archiveService.archive(principal, 't1'))).resolves.toBeUndefined();
      expect(warning).toHaveBeenCalledTimes(1);
      warning.mockRestore();
    });

    it('REG-1: cancels immediately outside an after-commit scope', async () => {
      await archiveService.archive(principal, 't1');
      expect(cancel).toHaveBeenCalledWith('u', 'p1', 'j1', true);
    });
  });
});

/** #436: a workspace message that would queue a new turn is refused when no runner serves the stored thread. */
describe('WorkspaceThreadsService.sendMessage serve check (#436)', () => {
  const stored = { id: 't1', kind: 'WORKSPACE' as const, projectId: 'p1', createdById: 'u', mode: 'read' as const, backend: { kind: 'native' as const, model: 'gone/model' } };
  const message = { id: 'm1', seq: 1 };
  const principal: UserPrincipal = { actorType: 'user', id: 'u', role: 'MEMBER', email: 'u@example.com', name: 'Test', blacklisted: false, revoked: false, authorities: [] };

  const build = (misfit: string | null) => {
    const threadServeMisfit = vi.fn(async () => misfit);
    const sendMessage = vi.fn(async (input: { assertServed?: (need: unknown) => Promise<void> }) => {
      await input.assertServed?.({ backend: stored.backend, kind: stored.kind, mode: stored.mode });
      return { message, jobId: 'j1', deduplicated: false };
    });
    const service = new WorkspaceThreadsService(
      { get: vi.fn(async () => stored), sendMessage, threadServeMisfit } as unknown as ChatThreadRepository,
      {} as IFleetRepoRepository, {} as SkillsService, { threadsEnabled: true } as IFleetConfig,
      { findAllForPrincipal: vi.fn(async () => [{ id: 'p1' }]) } as unknown as ProjectsService,
      {} as ProjectAccessService, { can: vi.fn(async () => allow()) } as unknown as PermissionService, {} as never, new AfterCommitService(), {} as never,
    );
    return { service, sendMessage, threadServeMisfit };
  };
  const send = (service: WorkspaceThreadsService) => service.sendMessage(principal, 't1', { text: 'hi', clientMessageId: 'c1' });

  it('refuses with the create 409 when no runner serves the thread backend', async () => {
    const { service, threadServeMisfit } = build('thread_backend');
    await expect(send(service)).rejects.toMatchObject({ code: 409, prefix: 'threads.backendUnavailable', args: { field: 'backend.model', value: 'gone/model' } });
    expect(threadServeMisfit).toHaveBeenCalledWith({ backend: stored.backend, kind: 'WORKSPACE', mode: 'read' });
  });

  it('refuses with the hosting-capability cause when no runner hosts workspace threads', async () => {
    const { service } = build('workspace_threads');
    await expect(send(service)).rejects.toMatchObject({ code: 409, prefix: 'threads.workspaceThreadsUnavailable' });
  });

  it('sends when a runner serves the thread, and when no thread-capable runner is enrolled (judge answers null)', async () => {
    const { service, sendMessage } = build(null);
    await expect(send(service)).resolves.toMatchObject({ jobId: 'j1' });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});

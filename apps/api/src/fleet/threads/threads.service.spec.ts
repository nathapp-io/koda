import type { PermissionService } from '../../permissions/permission.service';
import type { UserPrincipal } from '../../auth/principal/koda-principal.types';
import { Logger } from '@nestjs/common';
import { ValidationAppException } from '@nathapp/nestjs-common';
import { AfterCommitService } from '../../permissions/after-commit.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { ConfigType } from '@nestjs/config';
import { fleetConfig } from '../../config/fleet.config';
import { SkillsService } from '../../skills/skills.service';
import type { IFleetRepoRepository, FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import type { FleetJobsService } from '../jobs/fleet-jobs.service';
import type { FleetTicketsService } from '../tickets/fleet-tickets.service';
import type { ChatThreadRecord, ChatMessageRecord, ChatThreadRepository, ThreadPrContext } from './domain/chat-thread.domain';
import type { ProjectBriefService } from './project-brief.service';
import { ThreadsService } from './threads.service';

/**
 * The ProjectBriefService stub every construction passes (S5b US-003): a fixed repository section and no repository
 * read, so an existing expectation never depends on the brief block.
 */
const briefStub = (section = 'Repository context: unavailable (no repository)') =>
  ({ resolveRepoContext: vi.fn(async () => section) }) as unknown as ProjectBriefService;

const principal = { id: 'u1', actorType: 'user', role: 'MEMBER', email: 'u@test', name: 'User', blacklisted: false, revoked: false, authorities: [] } satisfies UserPrincipal;
const permissionStub = () => ({ can: vi.fn().mockResolvedValue({ allowed: false }) }) as unknown as PermissionService;
/**
 * ticket-spec-step US-001: the create-time ticket lookup; every construction that does not test it refuses nothing.
 * ticket-spec-step US-002: the detail's open-PR count answers "none" unless a test says otherwise.
 */
const ticketsStub = () => ({
  resolveForDispatch: vi.fn(async () => []),
  findOpenVcsPrLinks: vi.fn(async () => []),
}) as unknown as FleetTicketsService;

const record: ChatThreadRecord = {
  mode: 'read',
  id: 't1', kind: 'REPO', projectId: 'p1', repoId: 'r1', baseRef: 'main', feature: 'auth', title: 'T', ticket: null, createdById: 'u1', runnerId: null,
  backend: { kind: 'native', model: 'm1' }, status: 'ACTIVE', archivedAt: null, skills: [],
  maxCostUsd: '5', costUsd: '0', tokens: null, specPath: '.nax/features/auth/spec.md', pendingQuestion: null,
  session: null, lastActivityAt: new Date('2026-10-01T00:00:00.000Z'), createdAt: new Date('2026-10-01T00:00:00.000Z'),
  activeJob: null, writtenPaths: [], publishedSha: null, specPublished: false, preApproval: null, lastWrite: null,
  // thread-grow-in-place US-002: a thread read carries its worktrees; this fixture is a REPO thread with none seeded.
  worktrees: [{ id: 'tw1', threadId: 't1', repoId: 'r1', repo: 'acme/app', feature: 'auth', baseRef: 'main', specPath: '.nax/features/auth/spec.md', writtenPaths: [], publishedSha: null, specPublished: true, lastWrite: null, stale: false, prUrl: null, prNumber: null, prError: null, prRequestedById: null, prRequestedByType: null, prReviewJobId: null, prReviewError: null, latestSpecVersion: null, latestSpecSha256: null, latestSpecUiImpact: null, publishedSpecSha256: null, prState: null, removedAt: null, removedReason: null, unpublished: false, mocksAhead: false, mockSkipReason: null, uiMockGap: null, mockRefsUnnamed: [], createdAt: new Date('2026-10-01T00:00:00.000Z'), updatedAt: new Date('2026-10-01T00:00:00.000Z') }],
};

describe('ThreadsService.prepareSendMessage', () => {
  function build() {
    const threads = { get: vi.fn().mockResolvedValue(record), sendMessage: vi.fn().mockResolvedValue({ message: { id: 'm1' }, jobId: 'j1', deduplicated: false }) };
    const brief = briefStub('ctx');
    const service = new ThreadsService(threads as unknown as ChatThreadRepository, {} as IFleetRepoRepository, {} as SkillsService, {} as ConfigType<typeof fleetConfig>, {} as FleetJobsService, brief, new AfterCommitService(), permissionStub(), {} as never, ticketsStub());
    return { service, threads, brief };
  }
  it('message AC-7: rejects invalid text before reading repository context', async () => {
    const { service, brief } = build();
    await expect(service.prepareSendMessage('p1', 't1', 'u1', { text: '', clientMessageId: 'c1' }, true)).rejects.toBeInstanceOf(ValidationAppException);
    await expect(service.prepareSendMessage('p1', 't1', 'u1', { text: '', clientMessageId: 'c1' }, true)).rejects.toMatchObject({ response: { prefix: 'threads.input' } });
    expect(brief.resolveRepoContext).not.toHaveBeenCalled();
  });
  it('message AC-8: resolves context once before returning the repository mutation', async () => {
    const { service, threads, brief } = build();
    const mutate = await service.prepareSendMessage('p1', 't1', 'u1', { text: 'hi', clientMessageId: 'c1' }, true);
    expect(brief.resolveRepoContext).toHaveBeenCalledExactlyOnceWith('r1');
    expect(threads.sendMessage).not.toHaveBeenCalled();
    await mutate();
    expect(threads.sendMessage).toHaveBeenCalledExactlyOnceWith({ scope: { kind: 'project', projectId: 'p1' }, threadId: 't1', userId: 'u1', text: 'hi', clientMessageId: 'c1', imageIds: [], repoContext: 'ctx', canOperate: true, assertServed: expect.any(Function) });
    expect(brief.resolveRepoContext).toHaveBeenCalledOnce();
  });
});

describe('ThreadsService.list', () => {
  it('US-001 AC10: answers { items, threadsEnabled } with threadsEnabled read from the config at each call', async () => {
    const threads = { list: vi.fn().mockResolvedValue([record]) } as unknown as ChatThreadRepository;
    const config: ConfigType<typeof fleetConfig> = { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>;
    const service = new ThreadsService(
      threads,
      {} as unknown as IFleetRepoRepository,
      {} as unknown as SkillsService,
      config,
      {} as unknown as FleetJobsService,
      briefStub(),
      new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
    );

    const open = await service.list('p1', undefined, 0, 20);
    expect(open.items).toEqual([record]);
    expect(open.threadsEnabled).toBe(true);

    config.threadsEnabled = false;
    const closed = await service.list('p1', undefined, 0, 20);
    expect(closed.threadsEnabled).toBe(false);
  });
});

describe('ThreadsService.get (US-003 AC-12)', () => {
  it('passes a stored session notice through unchanged, with the send refusal and handoff beside it', async () => {
    const session = {
      jobId: 'j1', state: 'live' as const, resumed: false, contextReset: false, reason: null, at: 'A', projectCodeUnavailableOn: 'wk-mac',
    };
    const threads = {
      get: vi.fn().mockResolvedValue({ ...record, kind: 'PROJECT', repoId: null, session }),
      sendRefusalOf: vi.fn().mockResolvedValue(null),
      handoff: vi.fn().mockResolvedValue({ plan: null, run: null }),
      handoffs: vi.fn().mockResolvedValue(new Map([['r1', { plan: null, run: null }]])),
      pendingActions: vi.fn().mockResolvedValue([]),
      movable: vi.fn().mockResolvedValue(false),
      publishPrSupported: vi.fn().mockResolvedValue(true),
    } as unknown as ChatThreadRepository;
    const service = new ThreadsService(
      threads,
      {} as unknown as IFleetRepoRepository,
      {} as unknown as SkillsService,
      { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>,
      {} as unknown as FleetJobsService,
      briefStub(),
      new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
    );

    const thread = await service.get('p1', 't1');

    expect(thread.session).toEqual(session);
    expect(thread.queuedTurn).toBeNull();
    expect(thread.sendRefusal).toBeNull();
    expect(thread.handoff).toEqual({ plan: null, run: null });
    expect(thread.pendingActions).toEqual([]);
    // pr-commands US-011 (PUBLISH-ENH-3): the detail carries what the repository judged about the pinned runner.
    expect(thread.publishPrSupported).toBe(true);
  });
});

describe('ThreadsService.get worktree handoffs (branch fix M1)', () => {
  const worktreeOf = (repoId: string) => ({
    ...record.worktrees[0],
    id: `tw-${repoId}`, repoId, feature: repoId,
  });

  const build = (worktrees: ChatThreadRecord['worktrees'], handoffs: Map<string, { plan: { jobId: string; state: string; stateReason: string | null } | null; run: { jobId: string; state: string; stateReason: string | null } | null }>) => {
    const threads = {
      get: vi.fn().mockResolvedValue({ ...record, kind: 'PROJECT', repoId: null, worktrees }),
      sendRefusalOf: vi.fn().mockResolvedValue(null),
      handoff: vi.fn(async () => ({ plan: null, run: null })),
      handoffs: vi.fn().mockResolvedValue(handoffs),
      pendingActions: vi.fn().mockResolvedValue([]),
      movable: vi.fn().mockResolvedValue(false),
      publishPrSupported: vi.fn().mockResolvedValue(null),
    } as unknown as ChatThreadRepository;
    const service = new ThreadsService(
      threads,
      {} as unknown as IFleetRepoRepository,
      {} as unknown as SkillsService,
      { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>,
      {} as unknown as FleetJobsService,
      briefStub(),
      new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
    );
    return { service, threads };
  };

  it('M1: one batched read answers every worktree\'s handoff, never one handoff() call per row', async () => {
    const plan = { jobId: 'p2', state: 'COMPLETED', stateReason: null };
    const run = { jobId: 'r2', state: 'RUNNING', stateReason: null };
    const { service, threads } = build(
      [worktreeOf('r1'), worktreeOf('r2'), worktreeOf('r3')],
      new Map([['r1', { plan, run: null }], ['r2', { plan: null, run }]]),
    );

    const thread = await service.get('p1', 't1');

    expect(threads.handoffs).toHaveBeenCalledExactlyOnceWith('t1', ['r1', 'r2', 'r3']);
    expect(threads.handoff).not.toHaveBeenCalled();
    expect(thread.worktrees.map((row) => row.handoff)).toEqual([
      { plan, run: null }, { plan: null, run }, { plan: null, run: null },
    ]);
    // A thread with several worktrees carries no single thread-level handoff.
    expect(thread.handoff).toEqual({ plan: null, run: null });
  });

  it('M1: a single worktree\'s handoff is both the row\'s and the thread\'s, from the one batched read', async () => {
    const plan = { jobId: 'p2', state: 'COMPLETED', stateReason: null };
    const { service, threads } = build([worktreeOf('r1')], new Map([['r1', { plan, run: null }]]));

    const thread = await service.get('p1', 't1');

    expect(threads.handoffs).toHaveBeenCalledExactlyOnceWith('t1', ['r1']);
    expect(thread.handoff).toEqual({ plan, run: null });
    expect(thread.worktrees[0]?.handoff).toEqual({ plan, run: null });
  });

  it('M1: a thread with no worktree reads no handoff at all', async () => {
    const { service, threads } = build([], new Map());

    const thread = await service.get('p1', 't1');

    expect(threads.handoffs).not.toHaveBeenCalled();
    expect(thread.handoff).toEqual({ plan: null, run: null });
  });
});

describe('ThreadsService.get queued turn', () => {
  const make = (activeJob: { id: string; state: string } | null, verdict = { jobId: 'j1', queuedAt: new Date('2026-10-15T12:00:00.000Z'), verdict: 'no_fit' as const, reasons: [] }) => {
    const threads = {
      get: vi.fn().mockResolvedValue({ ...record, activeJob }),
      sendRefusalOf: vi.fn().mockResolvedValue(null), handoff: vi.fn().mockResolvedValue({ plan: null, run: null }),
      handoffs: vi.fn().mockResolvedValue(new Map([['r1', { plan: null, run: null }]])),
      pendingActions: vi.fn().mockResolvedValue([]),
      movable: vi.fn().mockResolvedValue(false),
      publishPrSupported: vi.fn().mockResolvedValue(null),
    } as unknown as ChatThreadRepository;
    const placement = { queuedVerdict: vi.fn().mockResolvedValue(verdict) };
    const service = new ThreadsService(threads, {} as never, {} as never, { threadsEnabled: true, jobQueuedWarnSec: 60 } as never, {} as never,
      briefStub(), new AfterCommitService(), permissionStub(), placement as never, ticketsStub());
    return { service, placement };
  };

  it('AC-6: running job returns null without querying placement', async () => {
    const { service, placement } = make({ id: 'j1', state: 'RUNNING' });
    expect((await service.get('p1', 't1')).queuedTurn).toBeNull();
    expect(placement.queuedVerdict).not.toHaveBeenCalled();
  });

  it('AC-7: queued job passes the warning threshold and exposes the computed verdict', async () => {
    const verdict = { jobId: 'j1', queuedAt: new Date('2026-10-15T12:00:00.000Z'), verdict: 'no_fit' as const, reasons: [] };
    const { service, placement } = make({ id: 'j1', state: 'QUEUED' }, verdict);
    const result = await service.get('p1', 't1');
    expect(placement.queuedVerdict).toHaveBeenCalledWith('j1', expect.any(Date), 60);
    expect(result.queuedTurn).toBe(verdict);
  });

  it('AC-8/9: queued detail includes creator-bearing visible holders and hidden session count', async () => {
    const verdict = {
      jobId: 'j1', queuedAt: new Date('2026-10-15T12:00:00.000Z'), verdict: 'no_fit' as const,
      reasons: [{ runnerId: 'r1', runnerName: 'Runner 1', reason: 'thread_slots' as const }],
    };
    const threads = {
      get: vi.fn().mockResolvedValue({ ...record, activeJob: { id: 'j1', state: 'QUEUED' } }),
      sendRefusalOf: vi.fn().mockResolvedValue(null), handoff: vi.fn().mockResolvedValue({ plan: null, run: null }),
      handoffs: vi.fn().mockResolvedValue(new Map([['r1', { plan: null, run: null }]])),
      pendingActions: vi.fn().mockResolvedValue([]), movable: vi.fn().mockResolvedValue(false),
      publishPrSupported: vi.fn().mockResolvedValue(null),
      slotHolders: vi.fn().mockResolvedValue([{ runnerId: 'r1', id: 'holder', title: 'Visible', jobId: 'j2', createdById: 'u2' }]),
      slotSessionCounts: vi.fn().mockResolvedValue(new Map([['r1', 3]])),
    } as unknown as ChatThreadRepository;
    const placement = { queuedVerdict: vi.fn().mockResolvedValue(verdict) };
    const service = new ThreadsService(threads, {} as never, {} as never, { threadsEnabled: true, jobQueuedWarnSec: 60 } as never,
      {} as never, briefStub(), new AfterCommitService(), permissionStub(), placement as never, ticketsStub());

    const result = await service.get('p1', 't1');

    expect(result.queuedTurn?.reasons[0]).toMatchObject({
      holders: [{ id: 'holder', title: 'Visible', jobId: 'j2', createdById: 'u2' }], hiddenHolders: 2,
    });
    expect(result.queuedTurn?.reasons[0]).not.toHaveProperty('runnerId');
  });
});

describe('ThreadsService.get pending actions (S5b US-004)', () => {
  const action = {
    id: 'ap1', approvalId: 'ap1', tool: 'koda_add_comment', preview: 'Add a comment to KODA-1 "Fix login":\n\nhello',
    projectSlug: 'web', expiresAt: new Date('2026-10-24T09:00:00.000Z'), createdAt: new Date('2026-10-23T09:00:00.000Z'),
  };

  it('AC-1..AC-3: the project detail answers the repository\'s pending actions of that thread, unchanged', async () => {
    const pendingActions = vi.fn().mockResolvedValue([action]);
    const threads = {
      get: vi.fn().mockResolvedValue(record), sendRefusalOf: vi.fn().mockResolvedValue(null),
      handoff: vi.fn().mockResolvedValue({ plan: null, run: null }), pendingActions,
      handoffs: vi.fn().mockResolvedValue(new Map([['r1', { plan: null, run: null }]])),
      movable: vi.fn().mockResolvedValue(false),
      publishPrSupported: vi.fn().mockResolvedValue(false),
    } as unknown as ChatThreadRepository;
    const service = new ThreadsService(
      threads,
      {} as unknown as IFleetRepoRepository,
      {} as unknown as SkillsService,
      { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>,
      {} as unknown as FleetJobsService,
      briefStub(),
      new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
    );

    const thread = await service.get('p1', 't1');

    expect(thread.pendingActions).toEqual([action]);
    expect(pendingActions).toHaveBeenCalledWith({ kind: 'project', projectId: 'p1' }, 't1');
  });
});

/**
 * ticket-spec-step US-002: the thread detail's `ticketOpenPr`, the #231 open-VCS-PR rule the ticket page reads so a
 * Run handoff from a thread can refuse before it is submitted. The count is the ticket's own open `vcs` PR links.
 */
describe('ThreadsService.get ticket open PR (ticket-spec-step US-002)', () => {
  const ticket = { id: 't1', ref: 'WEB-3', title: 'Login on mobile', status: 'IN_PROGRESS' };

  const build = (threadTicket: ChatThreadRecord['ticket'], links: Array<{ ticketId: string; url: string }>) => {
    const findOpenVcsPrLinks = vi.fn().mockResolvedValue(links);
    const threads = {
      get: vi.fn().mockResolvedValue({ ...record, id: 'th-1', ticket: threadTicket }),
      sendRefusalOf: vi.fn().mockResolvedValue(null), handoff: vi.fn().mockResolvedValue({ plan: null, run: null }),
      handoffs: vi.fn().mockResolvedValue(new Map([['r1', { plan: null, run: null }]])),
      pendingActions: vi.fn().mockResolvedValue([]), movable: vi.fn().mockResolvedValue(false),
      publishPrSupported: vi.fn().mockResolvedValue(null),
    } as unknown as ChatThreadRepository;
    const service = new ThreadsService(
      threads,
      {} as unknown as IFleetRepoRepository,
      {} as unknown as SkillsService,
      { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>,
      {} as unknown as FleetJobsService,
      briefStub(),
      new AfterCommitService(), permissionStub(), {} as never,
      { resolveForDispatch: vi.fn(async () => []), findOpenVcsPrLinks } as unknown as FleetTicketsService,
    );
    return { service, findOpenVcsPrLinks };
  };

  it('AC-6: answers ticketOpenPr true when the ticket has an open VCS PR, asked for that ticket alone', async () => {
    const { service, findOpenVcsPrLinks } = build(ticket, [{ ticketId: 't1', url: 'https://github.com/acme/app/pull/7' }]);

    const thread = await service.get('p1', 'th-1');

    expect(findOpenVcsPrLinks).toHaveBeenCalledExactlyOnceWith(['t1']);
    expect(thread.ticketOpenPr).toBe(true);
  });

  it('AC-7: answers ticketOpenPr false when the linked ticket has no open VCS PR', async () => {
    const { service, findOpenVcsPrLinks } = build(ticket, []);

    const thread = await service.get('p1', 'th-1');

    expect(findOpenVcsPrLinks).toHaveBeenCalledExactlyOnceWith(['t1']);
    expect(thread.ticketOpenPr).toBe(false);
  });

  it('AC-8: answers ticketOpenPr false for a thread without a ticket, and asks nothing', async () => {
    const { service, findOpenVcsPrLinks } = build(null, [{ ticketId: 't1', url: 'https://github.com/acme/app/pull/7' }]);

    const thread = await service.get('p1', 'th-1');

    expect(thread.ticketOpenPr).toBe(false);
    expect(findOpenVcsPrLinks).not.toHaveBeenCalled();
  });
});

describe('ThreadsService.plan (US-006)', () => {
  it('dispatches a published thread plan on its feature branch with default cap and thread id', async () => {
    const dispatch = vi.fn().mockResolvedValue({ job: { id: 'j1' } });
    const threads = { get: vi.fn().mockResolvedValue({ ...record, specPublished: true, runnerId: 'runner-1' }) } as unknown as ChatThreadRepository;
    const service = new ThreadsService(
      threads,
      {} as unknown as IFleetRepoRepository,
      {} as unknown as SkillsService,
      { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>,
      { dispatch } as unknown as FleetJobsService,
      briefStub(),
      new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
    );

    await service.plan('p1', 't1', 'u1', {});
    expect(dispatch).toHaveBeenCalledWith('u1', 'p1', {
      repoId: 'r1', command: 'PLAN', ref: 'feat/auth', feature: 'auth',
      planFrom: '.nax/features/auth/spec.md', profiles: undefined, maxCostUsd: 5, pinnedRunnerId: 'runner-1',
    }, { threadId: 't1', originThreadId: 't1', auditKey: 'thread.plan' });
  });

  it('refuses a published thread whose owning runner was deleted', async () => {
    const dispatch = vi.fn();
    const threads = { get: vi.fn().mockResolvedValue({ ...record, specPublished: true, runnerId: null }) } as unknown as ChatThreadRepository;
    const service = new ThreadsService(threads, {} as unknown as IFleetRepoRepository, {} as unknown as SkillsService,
      { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>, { dispatch } as unknown as FleetJobsService, briefStub(), new AfterCommitService(), permissionStub(), {} as never, ticketsStub());
    await expect(service.plan('p1', 't1', 'u1', {})).rejects.toMatchObject({ code: 409, prefix: 'threads.runnerMissing' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('refuses before dispatch when the worktree spec is unpublished', async () => {
    const dispatch = vi.fn();
    const threads = { get: vi.fn().mockResolvedValue({ ...record, specPublished: true, worktrees: record.worktrees.map(worktree => ({ ...worktree, specPublished: false })) }) } as unknown as ChatThreadRepository;
    const service = new ThreadsService(
      threads,
      {} as unknown as IFleetRepoRepository,
      {} as unknown as SkillsService,
      { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>,
      { dispatch } as unknown as FleetJobsService,
      briefStub(),
      new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
    );
    await expect(service.plan('p1', 't1', 'u1', {})).rejects.toMatchObject({ code: 409, prefix: 'threads.notPublished', httpStatus: 409 });
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('ThreadsService.plan ticket handoff (US-003)', () => {
  const ticketActor = { principal, projectSlug: 'web' };
  const runLinkedCase = async (ticket: NonNullable<ChatThreadRecord['ticket']> | null, action: 'plan' | 'run') => {
    const dispatch = vi.fn().mockResolvedValue({ job: { id: 'j1' } });
    const thread = { ...record, id: 'th1', specPublished: true, runnerId: 'runner-1', ticket };
    const threads = { get: vi.fn().mockResolvedValue(thread), handoff: vi.fn().mockResolvedValue({ plan: { state: 'COMPLETED' }, run: null }) } as unknown as ChatThreadRepository;
    const service = new ThreadsService(threads, {} as never, {} as never, { threadsEnabled: true } as never,
      { dispatch } as unknown as FleetJobsService, briefStub(), new AfterCommitService(), permissionStub(), {} as never, ticketsStub());
    if (action === 'plan') await service.plan('p1', 'th1', 'u1', {}, false, ticketActor);
    else await service.run('p1', 'th1', 'u1', {}, false, ticketActor);
    return dispatch.mock.calls[0];
  };

  it('AC-1/2: plan links an eligible ticket and passes the ticket actor', async () => {
    const [,, dto, options] = await runLinkedCase({ id: 'tk1', ref: 'WEB-3', title: 'Login', status: 'CREATED' }, 'plan');
    expect(dto.ticketRefs).toEqual(['WEB-3']);
    expect(options).toEqual({ threadId: 'th1', originThreadId: 'th1', auditKey: 'thread.plan', ticketActor });
  });

  it.each(['CLOSED', 'REJECTED'] as const)('AC-3/4/5: plan omits %s ticket keys', async (status) => {
    const [,, dto, options] = await runLinkedCase({ id: 'tk1', ref: 'WEB-3', title: 'Login', status }, 'plan');
    expect(dto).not.toHaveProperty('ticketRefs');
    expect(options).not.toHaveProperty('ticketActor');
  });

  it('AC-6/12: plan leaves ticket-null handoff exact and does not attach an actor', async () => {
    const [,, dto, options] = await runLinkedCase(null, 'plan');
    expect(dto).not.toHaveProperty('ticketRefs');
    expect(options).toEqual({ threadId: 'th1', originThreadId: 'th1', auditKey: 'thread.plan' });
  });

  it('AC-7/8: run links an eligible ticket and passes the ticket actor', async () => {
    const [,, dto, options] = await runLinkedCase({ id: 'tk1', ref: 'WEB-3', title: 'Login', status: 'VERIFIED' }, 'run');
    expect(dto.ticketRefs).toEqual(['WEB-3']);
    expect(options).toEqual({ threadId: 'th1', originThreadId: 'th1', auditKey: 'thread.run', ticketActor });
  });

  it('AC-9: run omits a CLOSED ticket', async () => {
    const [,, dto] = await runLinkedCase({ id: 'tk1', ref: 'WEB-3', title: 'Login', status: 'CLOSED' }, 'run');
    expect(dto).not.toHaveProperty('ticketRefs');
  });
});

describe('ThreadsService.run (US-007)', () => {
  const completedPlan = { plan: { jobId: 'plan-1', state: 'COMPLETED', stateReason: null }, run: null };
  const runService = (threads: Partial<ChatThreadRepository>, dispatch: ReturnType<typeof vi.fn>, enabled = true) => new ThreadsService(
    threads as ChatThreadRepository,
    {} as unknown as IFleetRepoRepository,
    {} as unknown as SkillsService,
    { threadsEnabled: enabled } as unknown as ConfigType<typeof fleetConfig>,
    { dispatch } as unknown as FleetJobsService,
    briefStub(),
    new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
  );

  it('AC-1: dispatches a RUN on the feature branch pinned to the thread runner, with the default cap and thread id', async () => {
    const dispatch = vi.fn().mockResolvedValue({ job: { id: 'j1' } });
    const service = runService({
      get: vi.fn().mockResolvedValue({ ...record, runnerId: 'runner-1' }),
      handoff: vi.fn().mockResolvedValue(completedPlan),
    }, dispatch);

    await service.run('p1', 't1', 'u1', {});
    expect(dispatch).toHaveBeenCalledWith('u1', 'p1', {
      repoId: 'r1', command: 'RUN', ref: 'feat/auth', feature: 'auth',
      profiles: undefined, maxCostUsd: 5, bashMode: undefined, pinnedRunnerId: 'runner-1',
    }, { threadId: 't1', originThreadId: 't1', auditKey: 'thread.run' });
  });

  it('AC-2: refuses with threads.notPlanned when the thread has no PLAN job', async () => {
    const dispatch = vi.fn();
    const service = runService({
      get: vi.fn().mockResolvedValue(record),
      handoff: vi.fn().mockResolvedValue({ plan: null, run: null }),
    }, dispatch);

    await expect(service.run('p1', 't1', 'u1', {})).rejects.toMatchObject({ code: 409, prefix: 'threads.notPlanned', httpStatus: 409 });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('refuses a completed plan whose owning runner was deleted', async () => {
    const dispatch = vi.fn();
    const service = runService({
      get: vi.fn().mockResolvedValue({ ...record, runnerId: null }),
      handoff: vi.fn().mockResolvedValue(completedPlan),
    }, dispatch);
    await expect(service.run('p1', 't1', 'u1', {})).rejects.toMatchObject({ code: 409, prefix: 'threads.runnerMissing' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('AC-3: refuses with threads.notPlanned when the latest PLAN job is not COMPLETED', async () => {
    const dispatch = vi.fn();
    const service = runService({
      get: vi.fn().mockResolvedValue(record),
      handoff: vi.fn().mockResolvedValue({ plan: { jobId: 'plan-2', state: 'FAILED', stateReason: 'branch_mismatch' }, run: null }),
    }, dispatch);

    await expect(service.run('p1', 't1', 'u1', {})).rejects.toMatchObject({ code: 409, prefix: 'threads.notPlanned', httpStatus: 409 });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('AC-3: forwards acknowledgeOpenPr only when explicitly true', async () => {
    const dispatch = vi.fn().mockResolvedValue({ job: { id: 'j1' } });
    const service = runService({
      get: vi.fn().mockResolvedValue({ ...record, runnerId: 'runner-1' }),
      handoff: vi.fn().mockResolvedValue(completedPlan),
    }, dispatch);

    await service.run('p1', 't1', 'u1', { acknowledgeOpenPr: true });
    expect(dispatch).toHaveBeenCalledWith('u1', 'p1', expect.objectContaining({ acknowledgeOpenPr: true }), { threadId: 't1', originThreadId: 't1', auditKey: 'thread.run' });
  });

  it('AC-4: omits acknowledgeOpenPr when it is not provided', async () => {
    const dispatch = vi.fn().mockResolvedValue({ job: { id: 'j1' } });
    const service = runService({
      get: vi.fn().mockResolvedValue({ ...record, runnerId: 'runner-1' }),
      handoff: vi.fn().mockResolvedValue(completedPlan),
    }, dispatch);

    await service.run('p1', 't1', 'u1', {});
    expect(dispatch.mock.calls[0]?.[2]).not.toHaveProperty('acknowledgeOpenPr');
  });

  it('AC-4: forwards the bashMode and profiles the caller chose', async () => {
    const dispatch = vi.fn().mockResolvedValue({ job: { id: 'j1' } });
    const service = runService({
      get: vi.fn().mockResolvedValue({ ...record, runnerId: 'runner-1' }),
      handoff: vi.fn().mockResolvedValue(completedPlan),
    }, dispatch);

    await service.run('p1', 't1', 'u1', { bashMode: 'escalate', profiles: ['native'], maxCostUsd: 3 });
    expect(dispatch).toHaveBeenCalledWith('u1', 'p1', expect.objectContaining({
      command: 'RUN', profiles: ['native'], bashMode: 'escalate', maxCostUsd: 3,
    }), { threadId: 't1', originThreadId: 't1', auditKey: 'thread.run' });
  });

  it('refuses with threads.disabled before reading the plan when threads are off', async () => {
    const dispatch = vi.fn();
    const handoff = vi.fn();
    const service = runService({ get: vi.fn().mockResolvedValue(record), handoff }, dispatch, false);

    await expect(service.run('p1', 't1', 'u1', {})).rejects.toMatchObject({ code: 409, prefix: 'threads.disabled' });
    expect(handoff).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('refuses with threads.archived for an archived thread', async () => {
    const dispatch = vi.fn();
    const service = runService({ get: vi.fn().mockResolvedValue({ ...record, status: 'ARCHIVED' }), handoff: vi.fn().mockResolvedValue(completedPlan) }, dispatch);

    await expect(service.run('p1', 't1', 'u1', {})).rejects.toMatchObject({ code: 409, prefix: 'threads.archived' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('refuses a caller who is not the thread creator with 403 permissions when canOperate is false', async () => {
    const dispatch = vi.fn();
    const service = runService({ get: vi.fn().mockResolvedValue({ ...record, createdById: 'someone-else' }), handoff: vi.fn().mockResolvedValue(completedPlan) }, dispatch);

    await expect(service.run('p1', 't1', 'u1', {})).rejects.toMatchObject({ status: 403, prefix: 'permissions' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('US-002: runs another creator\'s thread as the caller when the any-row key holder passes canOperate', async () => {
    const dispatch = vi.fn().mockResolvedValue({ job: { id: 'j1' } });
    const service = runService({ get: vi.fn().mockResolvedValue({ ...record, createdById: 'someone-else', runnerId: 'runner-1' }), handoff: vi.fn().mockResolvedValue(completedPlan) }, dispatch);

    await service.run('p1', 't1', 'u1', {}, true);

    expect(dispatch).toHaveBeenCalledWith('u1', 'p1', expect.objectContaining({ command: 'RUN' }), { threadId: 't1', originThreadId: 't1', auditKey: 'thread.run' });
  });
});

describe('ThreadsService plan and run origin thread (thread-pipeline-awareness US-003)', () => {
  const dispatchOf = (threads: Partial<ChatThreadRepository>, dispatch: ReturnType<typeof vi.fn>) => new ThreadsService(
    threads as ChatThreadRepository,
    {} as unknown as IFleetRepoRepository,
    {} as unknown as SkillsService,
    { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>,
    { dispatch } as unknown as FleetJobsService,
    briefStub(),
    new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
  );

  it('AC-9 (thread-pipeline-awareness): plan names its thread as the dispatched job\'s origin thread', async () => {
    const dispatch = vi.fn().mockResolvedValue({ job: { id: 'j1' } });
    const service = dispatchOf({ get: vi.fn().mockResolvedValue({ ...record, specPublished: true, runnerId: 'runner-1' }) }, dispatch);

    await service.plan('p1', 't1', 'u1', {});

    expect(dispatch.mock.calls[0]?.[3]).toEqual(expect.objectContaining({ originThreadId: 't1', threadId: 't1' }));
  });

  it('AC-9 (thread-pipeline-awareness): run names its thread as the dispatched job\'s origin thread', async () => {
    const dispatch = vi.fn().mockResolvedValue({ job: { id: 'j1' } });
    const service = dispatchOf({
      get: vi.fn().mockResolvedValue({ ...record, runnerId: 'runner-1' }),
      handoff: vi.fn().mockResolvedValue({ plan: { jobId: 'plan-1', state: 'COMPLETED', stateReason: null }, run: null }),
    }, dispatch);

    await service.run('p1', 't1', 'u1', {});

    expect(dispatch.mock.calls[0]?.[3]).toEqual(expect.objectContaining({ originThreadId: 't1', threadId: 't1' }));
  });
});

describe('ThreadsService.create (US-003)', () => {
  const createService = (over: {
    config?: Partial<ConfigType<typeof fleetConfig>>;
    repos?: Partial<IFleetRepoRepository>;
    threads?: Partial<ChatThreadRepository>;
    snapshot?: ReturnType<typeof vi.fn>;
    permissions?: PermissionService;
    resolveForDispatch?: ReturnType<typeof vi.fn>;
  } = {}) => {
    const create = vi.fn().mockImplementation(async (input: Record<string, unknown>) => ({ ...record, ...input }));
    const findAnchor = vi.fn().mockResolvedValue({ id: 'r-anchor' });
    const findById = vi.fn().mockResolvedValue({ id: 'r1', projectId: 'p1', defaultBranch: 'trunk' });
    const snapshotForProject = over.snapshot ?? vi.fn().mockResolvedValue([]);
    const resolveForDispatch = over.resolveForDispatch ?? vi.fn().mockResolvedValue([]);
    const service = new ThreadsService(
      { create, threadServeMisfit: vi.fn().mockResolvedValue(null), ...over.threads } as unknown as ChatThreadRepository,
      { findAnchor, findById, ...over.repos } as unknown as IFleetRepoRepository,
      { snapshotForProject } as unknown as SkillsService,
      { threadsEnabled: true, ...over.config } as unknown as ConfigType<typeof fleetConfig>,
      {} as unknown as FleetJobsService,
      briefStub(),
      new AfterCommitService(), over.permissions ?? permissionStub(), {} as never,
      { resolveForDispatch } as unknown as FleetTicketsService,
    );
    return { service, create, findAnchor, findById, snapshotForProject, resolveForDispatch };
  };

  it('AC-11/12: creates a PROJECT thread against the project anchor with no repo lookup and null repo fields', async () => {
    const { service, create, findAnchor, findById } = createService();
    await service.create('p1', principal, { kind: 'PROJECT', title: 'Brainstorm', backend: { kind: 'native', model: 'm1' } });

    expect(findAnchor).toHaveBeenCalledWith('p1');
    expect(findById).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith({
      kind: 'PROJECT', mode: 'read', projectId: 'p1', repoId: null, baseRef: null, feature: null, title: 'Brainstorm',
      createdById: 'u1', backend: { kind: 'native', model: 'm1' }, skills: [], maxCostUsd: '10', ticketId: null,
    });
  });

  it('AC-13: refuses a PROJECT thread with threads.noFleetRepo when the project has no fleet repo', async () => {
    const { service, create, snapshotForProject } = createService({ repos: { findAnchor: vi.fn().mockResolvedValue(null) } });
    await expect(service.create('p1', principal, { kind: 'PROJECT', title: 'Brainstorm', backend: { kind: 'native' } }))
      .rejects.toMatchObject({ code: 409, prefix: 'threads.noFleetRepo', httpStatus: 409 });
    expect(create).not.toHaveBeenCalled();
    expect(snapshotForProject).not.toHaveBeenCalled();
  });

  it('keeps the REPO two-pass flow: the repo branch validates the baseRef and the created row carries the repo', async () => {
    const { service, create, findAnchor, findById } = createService();
    await service.create('p1', principal, { repoId: 'r1', feature: 'add-auth', title: 'Add auth', backend: { kind: 'native' } });

    expect(findById).toHaveBeenCalledWith('r1');
    expect(findAnchor).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ kind: 'REPO', repoId: 'r1', baseRef: 'trunk', feature: 'add-auth' }));
  });

  it('refuses a REPO create whose repo belongs to another project before any write', async () => {
    const { service, create } = createService({ repos: { findById: vi.fn().mockResolvedValue({ id: 'r1', projectId: 'other', defaultBranch: 'trunk' }) } });
    await expect(service.create('p1', principal, { repoId: 'r1', feature: 'add-auth', title: 'Add auth', backend: { kind: 'native' } }))
      .rejects.toMatchObject({ code: 404, prefix: 'fleet.repos' });
    expect(create).not.toHaveBeenCalled();
  });

  it('#399: refuses a PROJECT thread whose native model no enabled runner offers, before any write', async () => {
    const threadServeMisfit = vi.fn().mockResolvedValue('thread_backend');
    const { service, create, findAnchor } = createService({ threads: { threadServeMisfit } });
    await expect(service.create('p1', principal, { kind: 'PROJECT', title: 'Brainstorm', backend: { kind: 'native', model: 'deepseek/deepseek-v4.1-flash-1017' } }))
      .rejects.toMatchObject({ code: 409, prefix: 'threads.backendUnavailable', args: { field: 'backend.model', value: 'deepseek/deepseek-v4.1-flash-1017' } });
    expect(threadServeMisfit).toHaveBeenCalledWith({ backend: { kind: 'native', model: 'deepseek/deepseek-v4.1-flash-1017' }, kind: 'PROJECT', mode: 'read' });
    expect(findAnchor).toHaveBeenCalledWith('p1');   // the anchor check answers first (noFleetRepo before backendUnavailable)
    expect(create).not.toHaveBeenCalled();
  });

  it('US-001 AC-11: refuses a PROJECT thread no runner can host, naming the kind cause', async () => {
    const threadServeMisfit = vi.fn().mockResolvedValue('project_threads');
    const { service, create } = createService({ threads: { threadServeMisfit } });
    await expect(service.create('p1', principal, { kind: 'PROJECT', title: 'Brainstorm', backend: { kind: 'native', model: 'm1' } }))
      .rejects.toMatchObject({ code: 409, prefix: 'threads.projectThreadsUnavailable' });
    expect(threadServeMisfit).toHaveBeenCalledWith({ backend: { kind: 'native', model: 'm1' }, kind: 'PROJECT', mode: 'read' });
    expect(create).not.toHaveBeenCalled();
  });

  it('US-001 AC-11: judges a REPO thread with its own kind and mode', async () => {
    const threadServeMisfit = vi.fn().mockResolvedValue('thread_modes');
    const { service, create } = createService({ threads: { threadServeMisfit }, permissions: { can: vi.fn().mockResolvedValue({ allowed: true }) } as unknown as PermissionService });
    await expect(service.create('p1', principal, { repoId: 'r1', feature: 'add-auth', title: 'Add auth', mode: 'ask', backend: { kind: 'native', model: 'm1' } }))
      .rejects.toMatchObject({ code: 409, prefix: 'threads.modeUnavailable', args: { mode: 'ask' } });
    expect(threadServeMisfit).toHaveBeenCalledWith({ backend: { kind: 'native', model: 'm1' }, kind: 'REPO', mode: 'ask' });
    expect(create).not.toHaveBeenCalled();
  });

  it('#399: an unknown REPO answers 404 before the backend is judged', async () => {
    const threadServeMisfit = vi.fn().mockResolvedValue('thread_backend');
    const { service } = createService({ threads: { threadServeMisfit }, repos: { findById: vi.fn().mockResolvedValue(null) } });
    await expect(service.create('p1', principal, { repoId: 'missing', feature: 'add-auth', title: 'Add auth', backend: { kind: 'native' } }))
      .rejects.toMatchObject({ code: 404, prefix: 'fleet.repos' });
    expect(threadServeMisfit).not.toHaveBeenCalled();
  });

  it('#399: refuses a REPO thread whose ACP agent no enabled runner offers, before any write', async () => {
    const { service, create } = createService({ threads: { threadServeMisfit: vi.fn().mockResolvedValue('thread_backend') } });
    await expect(service.create('p1', principal, { repoId: 'r1', feature: 'add-auth', title: 'Add auth', backend: { kind: 'acp', agent: 'cursor' } }))
      .rejects.toMatchObject({ code: 409, prefix: 'threads.backendUnavailable', args: { field: 'backend.agent', value: 'cursor' } });
    expect(create).not.toHaveBeenCalled();
  });

  it('gates PROJECT exactly as it gates REPO: threads.disabled wins', async () => {
    const { service, create, findAnchor } = createService({ config: { threadsEnabled: false } });
    await expect(service.create('p1', principal, { kind: 'PROJECT', title: 'Brainstorm', backend: { kind: 'native' } }))
      .rejects.toMatchObject({ code: 409, prefix: 'threads.disabled' });
    expect(findAnchor).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  /**
   * ticket-spec-step US-001: a REPO create resolves the ticket the thread was created for and stores its id, once.
   */
  describe('the create-time ticket (ticket-spec-step US-001)', () => {
    const ticket = { id: 't1', ref: 'WEB-3', title: 'Login', status: 'CREATED' };
    const repoBody = { repoId: 'r1', feature: 'web-3-login', title: 'T', backend: { kind: 'native', model: 'm1' } } as const;

    it('AC-6: resolves the ticket and creates the thread with its id', async () => {
      const resolveForDispatch = vi.fn().mockResolvedValue([ticket]);
      const { service, create } = createService({ resolveForDispatch });

      await service.create('p1', principal, { ...repoBody, ticketRef: 'WEB-3' });

      expect(resolveForDispatch).toHaveBeenCalledExactlyOnceWith('p1', ['WEB-3']);
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ kind: 'REPO', feature: 'web-3-login', ticketId: 't1' }));
    });

    it('AC-7: a REPO create with no ticketRef creates the thread with ticketId null and resolves nothing', async () => {
      const resolveForDispatch = vi.fn().mockResolvedValue([]);
      const { service, create } = createService({ resolveForDispatch });

      await service.create('p1', principal, repoBody);

      expect(resolveForDispatch).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ kind: 'REPO', ticketId: null }));
    });

    it('AC-8: a ticket the dispatch lookup refuses fails the create and writes nothing', async () => {
      const resolveForDispatch = vi.fn().mockRejectedValue(new ValidationAppException({ reason: 'ticket WEB-9' }, 'fleet.dispatchInput'));
      const { service, create } = createService({ resolveForDispatch });

      await expect(service.create('p1', principal, { ...repoBody, ticketRef: 'WEB-9' }))
        .rejects.toMatchObject({ prefix: 'fleet.dispatchInput', args: { reason: 'ticket WEB-9' } });
      expect(create).not.toHaveBeenCalled();
    });

    it('normalizes the ref before the lookup, so a lower-case and padded ref resolves as its canonical form', async () => {
      const resolveForDispatch = vi.fn().mockResolvedValue([ticket]);
      const { service } = createService({ resolveForDispatch });

      await service.create('p1', principal, { ...repoBody, ticketRef: ' web-3 ' });

      expect(resolveForDispatch).toHaveBeenCalledExactlyOnceWith('p1', ['WEB-3']);
    });

    it('a PROJECT thread never resolves a ticket and stores null', async () => {
      const resolveForDispatch = vi.fn().mockResolvedValue([ticket]);
      const { service, create } = createService({ resolveForDispatch });

      await service.create('p1', principal, { kind: 'PROJECT', title: 'Brainstorm', backend: { kind: 'native', model: 'm1' } });

      expect(resolveForDispatch).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ kind: 'PROJECT', ticketId: null }));
    });
  });
});

describe('ThreadsService.discard (US-004)', () => {
  const discardService = (discard: ReturnType<typeof vi.fn>) => new ThreadsService(
    { discard } as unknown as ChatThreadRepository,
    {} as unknown as IFleetRepoRepository,
    {} as unknown as SkillsService,
    { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>,
    {} as unknown as FleetJobsService,
    briefStub(),
    new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
  );

  it('AC-1: passes the project, thread and user to the repository and returns its { jobId }', async () => {
    const discard = vi.fn().mockResolvedValue({ jobId: 'job-d1' });
    const service = discardService(discard);

    await expect(service.discard('p1', 't1', 'u1')).resolves.toEqual({ jobId: 'job-d1' });
    // US-002: the creator compare is the repository's, and `canOperate` rides last (absent = false).
    expect(discard).toHaveBeenCalledWith('p1', 't1', 'u1', false, undefined);
  });

  it('US-002: forwards the any-row key holder\'s canOperate so the repository skips the creator compare', async () => {
    const discard = vi.fn().mockResolvedValue({ jobId: 'job-d2' });
    const service = discardService(discard);

    await service.discard('p1', 't1', 'u1', true);

    expect(discard).toHaveBeenCalledWith('p1', 't1', 'u1', true, undefined);
  });
});

describe('ThreadsService.sendMessage repository context (S5b US-003)', () => {
  const SECTION = 'Repository context: unavailable (no repository)';
  const message: ChatMessageRecord = {
    id: 'm1', seq: 1, jobId: 'j1', turnId: 'j1', role: 'user', authorUserId: 'u1', clientMessageId: 'c1',
    content: 'hi', toolSummary: null, status: 'pending', errorReason: null, usage: null, costUsd: null,
    costSource: null, createdAt: new Date('2026-10-01T00:00:00.000Z'),
  };

  /**
   * A service whose brief stub, thread read and repository call all record into `order`, so the order of the two
   * calls the brief block depends on is asserted, not just their arguments.
   */
  const serviceFor = (thread: ChatThreadRecord | null, anchor: { id: string } | null = { id: 'r-anchor' }) => {
    const order: string[] = [];
    const resolveRepoContext = vi.fn(async (repoId: string | null) => {
      order.push(`resolve:${repoId === null ? 'null' : repoId}`);
      return SECTION;
    });
    const findAnchor = vi.fn(async () => anchor as FleetRepoRecord | null);
    const sendMessage = vi.fn(async (input: { repoContext?: string }) => {
      order.push(`send:${input.repoContext ?? 'none'}`);
      return { message, jobId: 'j1', deduplicated: false };
    });
    const get = vi.fn(async () => thread);
    const service = new ThreadsService(
      { get, sendMessage } as unknown as ChatThreadRepository,
      { findAnchor } as unknown as IFleetRepoRepository,
      {} as unknown as SkillsService,
      { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>,
      {} as unknown as FleetJobsService,
      { resolveRepoContext } as unknown as ProjectBriefService,
      new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
    );
    return { service, order, resolveRepoContext, findAnchor, sendMessage, get };
  };

  const projectThread: ChatThreadRecord = { ...record, kind: 'PROJECT', repoId: null, baseRef: null, feature: null, specPath: null };
  const send = (service: ThreadsService) => service.sendMessage('p1', 't1', 'u1', { text: 'hi', clientMessageId: 'c1' });

  it('AC-7: a PROJECT send resolves the anchor repository context once, before the repository call', async () => {
    const { service, order, resolveRepoContext, findAnchor, sendMessage } = serviceFor(projectThread);

    await send(service);

    expect(findAnchor).toHaveBeenCalledWith('p1');
    expect(resolveRepoContext).toHaveBeenCalledTimes(1);
    expect(resolveRepoContext).toHaveBeenCalledWith('r-anchor');
    expect(sendMessage).toHaveBeenCalledWith({ scope: { kind: 'project', projectId: 'p1' }, threadId: 't1', userId: 'u1', text: 'hi', clientMessageId: 'c1', imageIds: [], repoContext: SECTION, canOperate: false, assertServed: expect.any(Function) });
    expect(order).toEqual(['resolve:r-anchor', `send:${SECTION}`]);
  });

  it('AC-8: a REPO send resolves the thread own repository context and reads no anchor', async () => {
    const { service, resolveRepoContext, findAnchor } = serviceFor(record);

    await send(service);

    expect(resolveRepoContext).toHaveBeenCalledWith('r1');
    expect(findAnchor).not.toHaveBeenCalled();
  });

  it('AC-9: a PROJECT send in a project with no fleet repo resolves a null repository', async () => {
    const { service, resolveRepoContext, sendMessage } = serviceFor(projectThread, null);

    await send(service);

    expect(resolveRepoContext).toHaveBeenCalledWith(null);
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ repoContext: SECTION }));
  });

  it('skips the resolution and passes no repoContext when the thread is not there, so the repository answers not found', async () => {
    const { service, resolveRepoContext, sendMessage, get } = serviceFor(null);

    await send(service);

    expect(get).toHaveBeenCalledWith({ kind: 'project', projectId: 'p1' }, 't1');
    expect(resolveRepoContext).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ repoContext: undefined }));
  });
});

/**
 * Permissions P1 US-002: ownership comes from the keys. Every project write forwards the handler's
 * `canOperate` — true only for an any-row key holder — and the repository keeps its creator compare
 * when it is false. The default is false, so the unchanged workspace call sites keep the compare.
 */
describe('ThreadsService canOperate (US-002)', () => {
  const message: ChatMessageRecord = {
    id: 'm1', seq: 1, jobId: 'j1', turnId: 'j1', role: 'user', authorUserId: 'u1', clientMessageId: 'c1',
    content: 'hi', toolSummary: null, status: 'pending', errorReason: null, usage: null, costUsd: null,
    costSource: null, createdAt: new Date('2026-10-01T00:00:00.000Z'),
  };

  const serviceFor = (threads: Partial<ChatThreadRepository>) => new ThreadsService(
    {
      updateCap: vi.fn(async (..._args: unknown[]) => record),
      command: vi.fn(async () => undefined), unstartedTurnJob: vi.fn(async () => null),
      publish: vi.fn(async () => ({ jobId: null })),
      sendMessage: vi.fn(async () => ({ message, jobId: 'j1', deduplicated: false })),
      get: vi.fn(async () => record),
      ...threads,
    } as unknown as ChatThreadRepository,
    {} as unknown as IFleetRepoRepository,
    {} as unknown as SkillsService,
    { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>,
    { dispatch: vi.fn() } as unknown as FleetJobsService,
    briefStub(),
    new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
  );

  it('forwards canOperate to updateCap, stop, endSession, answer, publish and sendMessage', async () => {
    const threads = {
      updateCap: vi.fn(async () => record),
      command: vi.fn(async () => undefined), unstartedTurnJob: vi.fn(async () => null),
      publish: vi.fn(async () => ({ jobId: null })),
      sendMessage: vi.fn(async () => ({ message, jobId: 'j1', deduplicated: false })),
      get: vi.fn(async () => record),
    };
    const service = serviceFor(threads);

    await service.updateCap('p1', 't1', 'u1', 3, true);
    await service.stop('p1', 't1', 'u1', true);
    await service.endSession('p1', 't1', 'u1', true);
    await service.answer('p1', 't1', 'u1', { requestId: 'q1', text: 'yes' }, true);
    await service.publish('p1', 't1', 'u1', true);
    await service.sendMessage('p1', 't1', 'u1', { text: 'hi', clientMessageId: 'c1' }, true);

    expect(threads.updateCap).toHaveBeenCalledWith({ kind: 'project', projectId: 'p1' }, 't1', 'u1', '3', true);
    expect(threads.command).toHaveBeenCalledWith({ kind: 'project', projectId: 'p1' }, 't1', 'u1', 'THREAD_STOP_TURN', {}, true);
    expect(threads.command).toHaveBeenCalledWith({ kind: 'project', projectId: 'p1' }, 't1', 'u1', 'THREAD_CLOSE', {}, true);
    expect(threads.command).toHaveBeenCalledWith({ kind: 'project', projectId: 'p1' }, 't1', 'u1', 'THREAD_ANSWER', { requestId: 'q1', text: 'yes' }, true);
    expect(threads.publish).toHaveBeenCalledWith('p1', 't1', 'u1', true, false, undefined);
    expect(threads.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ threadId: 't1', userId: 'u1', canOperate: true }));
  });

  it('defaults canOperate to false, so a caller that passes nothing keeps the creator compare', async () => {
    const threads = {
      updateCap: vi.fn(async () => record),
      command: vi.fn(async () => undefined), unstartedTurnJob: vi.fn(async () => null),
      publish: vi.fn(async () => ({ jobId: null })),
      sendMessage: vi.fn(async () => ({ message, jobId: 'j1', deduplicated: false })),
      get: vi.fn(async () => record),
    };
    const service = serviceFor(threads);

    await service.updateCap('p1', 't1', 'u1', 3);
    await service.stop('p1', 't1', 'u1');
    await service.publish('p1', 't1', 'u1');
    await service.sendMessage('p1', 't1', 'u1', { text: 'hi', clientMessageId: 'c1' });

    expect(threads.updateCap).toHaveBeenCalledWith({ kind: 'project', projectId: 'p1' }, 't1', 'u1', '3', false);
    expect(threads.command).toHaveBeenCalledWith({ kind: 'project', projectId: 'p1' }, 't1', 'u1', 'THREAD_STOP_TURN', {}, false);
    expect(threads.publish).toHaveBeenCalledWith('p1', 't1', 'u1', false, false, undefined);
    expect(threads.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ canOperate: false }));
  });

  it('plans another creator\'s thread as the caller when canOperate is true', async () => {
    const dispatch = vi.fn().mockResolvedValue({ job: { id: 'j1' } });
    const service = new ThreadsService(
      { get: vi.fn(async () => ({ ...record, createdById: 'someone-else', specPublished: true, runnerId: 'runner-1' })) } as unknown as ChatThreadRepository,
      {} as unknown as IFleetRepoRepository,
      {} as unknown as SkillsService,
      { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>,
      { dispatch } as unknown as FleetJobsService,
      briefStub(),
      new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
    );

    await service.plan('p1', 't1', 'u1', {}, true);

    expect(dispatch).toHaveBeenCalledWith('u1', 'p1', expect.objectContaining({ command: 'PLAN' }), { threadId: 't1', originThreadId: 't1', auditKey: 'thread.plan' });
  });

  it('refuses a plan of another creator\'s thread with 403 permissions when canOperate is false', async () => {
    const dispatch = vi.fn();
    const service = new ThreadsService(
      { get: vi.fn(async () => ({ ...record, createdById: 'someone-else', specPublished: true, runnerId: 'runner-1' })) } as unknown as ChatThreadRepository,
      {} as unknown as IFleetRepoRepository,
      {} as unknown as SkillsService,
      { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>,
      { dispatch } as unknown as FleetJobsService,
      briefStub(),
      new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
    );

    await expect(service.plan('p1', 't1', 'u1', {})).rejects.toMatchObject({ status: 403, prefix: 'permissions' });
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('ThreadsService archive after commit', () => {
  function build(jobId: string | null = 'j1') {
    const afterCommit = new AfterCommitService();
    const archive = vi.fn().mockResolvedValue(jobId);
    const cancel = vi.fn().mockResolvedValue(undefined);
    const service = new ThreadsService({ archive } as unknown as ChatThreadRepository,
      {} as IFleetRepoRepository, {} as SkillsService, {} as ConfigType<typeof fleetConfig>,
      { cancel } as unknown as FleetJobsService, briefStub(), afterCommit, permissionStub(), {} as never, ticketsStub());
    return { afterCommit, archive, cancel, service };
  }

  it('AC-11: defers cancellation until the scope returns, but cancels immediately without a scope', async () => {
    const { afterCommit, archive, cancel, service } = build();
    await afterCommit.scope(async () => {
      await service.archive('p1', 't1', 'u1', true);
      expect(cancel).not.toHaveBeenCalled();
    });
    expect(archive).toHaveBeenCalledWith({ kind: 'project', projectId: 'p1' }, 't1', 'u1', true, false);
    expect(cancel).toHaveBeenCalledExactlyOnceWith('u1', 'p1', 'j1', true);
    cancel.mockClear();
    await service.archive('p1', 't1', 'u1', true);
    expect(cancel).toHaveBeenCalledExactlyOnceWith('u1', 'p1', 'j1', true);
  });

  it('US-005 AC-15: a forced archive cancels the live job J after commit like any other and passes force to the repository', async () => {
    const { afterCommit, archive, cancel, service } = build('j1');
    await service.archive('p1', 't1', 'u1', true, true);
    expect(archive).toHaveBeenCalledExactlyOnceWith({ kind: 'project', projectId: 'p1' }, 't1', 'u1', true, true);
    expect(cancel).toHaveBeenCalledExactlyOnceWith('u1', 'p1', 'j1', true);
    cancel.mockClear();
    await afterCommit.scope(() => service.archive('p1', 't1', 'u1', true, true));
    expect(archive).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledExactlyOnceWith('u1', 'p1', 'j1', true);
  });

  it('AC-14: logs deferred non-conflict failures without rejecting; immediate failures propagate', async () => {
    const { afterCommit, cancel, service } = build();
    const error = new Error('cancel failed');
    cancel.mockRejectedValue(error);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    warn.mockClear();
    try {
      await expect(afterCommit.scope(() => service.archive('p1', 't1', 'u1', true))).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledExactlyOnceWith('archive cancel of job j1 failed: Error: cancel failed');
      await expect(service.archive('p1', 't1', 'u1', true)).rejects.toBe(error);
    } finally { warn.mockRestore(); }
  });

  it('drops cancellation on rollback and skips threads without a live job', async () => {
    const { afterCommit, cancel, service } = build();
    await expect(afterCommit.scope(async () => {
      await service.archive('p1', 't1', 'u1', true);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(cancel).not.toHaveBeenCalled();
    const idle = build(null);
    await idle.service.archive('p1', 't1', 'u1', true);
    expect(idle.cancel).not.toHaveBeenCalled();
  });

  it('ignores a conflict on either cancellation path', async () => {
    const { afterCommit, cancel, service } = build();
    cancel.mockRejectedValue(new ConflictAppException({}, 'threads.archived'));
    await expect(service.archive('p1', 't1', 'u1', true)).resolves.toBeUndefined();
    await expect(afterCommit.scope(() => service.archive('p1', 't1', 'u1', true))).resolves.toBeUndefined();
  });
});

/**
 * US-001 (#424): a mode change to `ask`/`full` needs a runner that can host that mode. The thread's own runner is
 * judged when it has one, because every later turn is pinned to it.
 */
describe('ThreadsService.assertModeServed (US-001)', () => {
  const build = (over: { get?: ReturnType<typeof vi.fn>; threadServeMisfit?: ReturnType<typeof vi.fn> } = {}) => {
    const get = over.get ?? vi.fn().mockResolvedValue({ ...record, runnerId: 'runner-1' });
    const threadServeMisfit = over.threadServeMisfit ?? vi.fn().mockResolvedValue(null);
    const service = new ThreadsService(
      { get, threadServeMisfit } as unknown as ChatThreadRepository,
      {} as IFleetRepoRepository, {} as SkillsService, {} as ConfigType<typeof fleetConfig>, {} as FleetJobsService,
      briefStub(), new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
    );
    return { service, get, threadServeMisfit };
  };

  it('AC-4: mode read returns without any capability refusal', async () => {
    const { service, get, threadServeMisfit } = build();
    await expect(service.assertModeServed('p1', 't1', 'read')).resolves.toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    expect(threadServeMisfit).not.toHaveBeenCalled();
  });

  it('judges a REPO thread by its own runner and the mode rule alone', async () => {
    const { service, threadServeMisfit } = build();
    await service.assertModeServed('p1', 't1', 'ask');
    expect(threadServeMisfit).toHaveBeenCalledWith({ backend: { kind: 'native', model: 'm1' }, kind: 'REPO', mode: 'ask', runnerId: 'runner-1', modesOnly: true, worktreeCount: 1 });
  });

  it('refuses a mode the thread\'s runner cannot host with 409 threads.modeUnavailable', async () => {
    const { service } = build({ threadServeMisfit: vi.fn().mockResolvedValue('thread_modes') });
    await expect(service.assertModeServed('p1', 't1', 'full')).rejects.toMatchObject({ code: 409, prefix: 'threads.modeUnavailable', args: { mode: 'full' } });
  });

  it('answers 404 when the thread does not exist', async () => {
    const { service } = build({ get: vi.fn().mockResolvedValue(null) });
    await expect(service.assertModeServed('p1', 'missing', 'ask')).rejects.toMatchObject({ code: 404, prefix: 'threads.notFound' });
  });

  it('US-008: judges a PROJECT thread by its own runner, its mode and its worktree count', async () => {
    const { service, threadServeMisfit } = build({ get: vi.fn().mockResolvedValue({ ...record, kind: 'PROJECT', mode: 'read' }) });
    await expect(service.assertModeServed('p1', 't1', 'ask')).resolves.toBeUndefined();
    expect(threadServeMisfit).toHaveBeenCalledWith({ backend: { kind: 'native', model: 'm1' }, kind: 'PROJECT', mode: 'ask', runnerId: null, modesOnly: true, worktreeCount: 1 });
  });

  it('US-008: refuses a PROJECT mode change with 409 threads.worktreesUnavailable when its runner lacks threadWorktrees', async () => {
    const { service } = build({
      get: vi.fn().mockResolvedValue({ ...record, kind: 'PROJECT', mode: 'read' }),
      threadServeMisfit: vi.fn().mockResolvedValue('thread_worktrees'),
    });
    await expect(service.assertModeServed('p1', 't1', 'ask')).rejects.toMatchObject({ code: 409, prefix: 'threads.worktreesUnavailable' });
  });
});

/**
 * #436: a message that would queue a new turn on a thread whose backend, kind or mode no enabled thread-capable runner
 * serves any more is refused with the same 409 create uses. The service hands the repository the judge; the repository
 * runs it after the duplicate check (so a retry answers the original message) and before anything is written.
 */
describe('ThreadsService.sendMessage serve check (#436)', () => {
  const stored = { ...record, kind: 'REPO' as const, mode: 'ask' as const, backend: { kind: 'native' as const, model: 'gone/model' } };
  const message = { id: 'm1', seq: 1 } as unknown as ChatMessageRecord;

  const build = (misfit: string | null) => {
    const threadServeMisfit = vi.fn(async () => misfit);
    const sendMessage = vi.fn(async (input: { assertServed?: (need: unknown) => Promise<void> }) => {
      // The repository's own order: the judge runs on the stored thread's need before the write.
      await input.assertServed?.({ backend: stored.backend, kind: stored.kind, mode: stored.mode });
      return { message, jobId: 'j1', deduplicated: false };
    });
    const service = new ThreadsService(
      { get: vi.fn(async () => stored), sendMessage, threadServeMisfit } as unknown as ChatThreadRepository,
      { findAnchor: vi.fn() } as unknown as IFleetRepoRepository,
      {} as unknown as SkillsService,
      { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>,
      {} as unknown as FleetJobsService, briefStub(), new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
    );
    return { service, sendMessage, threadServeMisfit };
  };
  const send = (service: ThreadsService) => service.sendMessage('p1', 't1', 'u1', { text: 'hi', clientMessageId: 'c1' });

  it('refuses with the create 409 when no runner serves the thread backend', async () => {
    const { service, threadServeMisfit } = build('thread_backend');
    await expect(send(service)).rejects.toMatchObject({ code: 409, prefix: 'threads.backendUnavailable', args: { field: 'backend.model', value: 'gone/model' } });
    expect(threadServeMisfit).toHaveBeenCalledWith({ backend: stored.backend, kind: 'REPO', mode: 'ask' });
  });

  it('refuses with the mode cause when no runner hosts the stored mode', async () => {
    const { service } = build('thread_modes');
    await expect(send(service)).rejects.toMatchObject({ code: 409, prefix: 'threads.modeUnavailable', args: { mode: 'ask' } });
  });

  it('sends when a runner serves the thread', async () => {
    const { service, sendMessage } = build(null);
    await expect(send(service)).resolves.toMatchObject({ jobId: 'j1', deduplicated: false });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('sends when no thread-capable runner is enrolled (the repository judge answers null: nothing to judge)', async () => {
    const { service, threadServeMisfit } = build(null);
    await expect(send(service)).resolves.toMatchObject({ deduplicated: false });
    expect(threadServeMisfit).toHaveBeenCalledTimes(1);
  });
});

/**
 * thread-publish-pr US-005: the two thread methods the PR review listener uses — the context a first-PR
 * dispatch is built from, and the bookkeeping that records its outcome on the thread.
 */
describe('ThreadsService.prContext / recordPrReview (thread-publish-pr US-005)', () => {
  function build(context: ThreadPrContext | null = null) {
    const threads = {
      prContext: vi.fn(async () => context),
      recordPrReview: vi.fn(async () => undefined),
    };
    const service = new ThreadsService(
      threads as unknown as ChatThreadRepository,
      {} as unknown as IFleetRepoRepository,
      {} as unknown as SkillsService,
      { threadsEnabled: true } as unknown as ConfigType<typeof fleetConfig>,
      {} as unknown as FleetJobsService, briefStub(), new AfterCommitService(), permissionStub(), {} as never, ticketsStub(),
    );
    return { service, threads };
  }

  it('AC-12: prContext for a thread whose repo row was deleted returns repoId null', async () => {
    const context: ThreadPrContext = {
      projectId: 'p1', repoId: null, autoReviewProfiles: [], autoReviewMaxCostUsd: '0.0000', requestedBy: { id: 'u1', type: 'USER' },
    };
    const { service, threads } = build(context);
    await expect(service.prContext('t1')).resolves.toEqual(context);
    await expect(service.prContext('t1')).resolves.toMatchObject({ repoId: null });
    expect(threads.prContext).toHaveBeenCalledWith('t1', undefined);
  });

  it('answers null for a thread that no longer exists', async () => {
    const { service } = build(null);
    await expect(service.prContext('gone')).resolves.toBeNull();
  });

  it('records a dispatched job id on the thread', async () => {
    const { service, threads } = build();
    await service.recordPrReview('t1', { jobId: 'J1' });
    expect(threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { jobId: 'J1' }, undefined);
  });

  it('records a refused dispatch as the thread error', async () => {
    const { service, threads } = build();
    await service.recordPrReview('t1', { error: 'dispatch_refused' });
    expect(threads.recordPrReview).toHaveBeenCalledExactlyOnceWith('t1', { error: 'dispatch_refused' }, undefined);
  });
});

import { AgentRouteCommands, AGENT_ROUTE_VARIANTS } from '../agents/agent-route.commands';
import { AgentsService } from '../agents/agents.service';
import { KbRouteCommands, KB_ROUTE_VARIANTS } from '../rag/kb-route.commands';
import { ProjectRouteCommands, PROJECT_ROUTE_VARIANTS } from '../projects/project-route.commands';
import type { ProjectsService } from '../projects/projects.service';
import type { ActorPrincipalLoader } from '../auth/principal/actor-principal.loader';
import { VcsConnectionService } from '../vcs/vcs-connection.service';
import { FleetReposService } from '../fleet/repos/fleet-repos.service';
import { FleetRepoRouteCommands } from '../fleet/repos/fleet-repo-route.commands';
import { Logger } from '@nestjs/common';
import { FleetJobLivePublisher } from '../fleet/jobs/fleet-job-live.publisher';
import { RunnerNotifier } from '../fleet/jobs/runner-notifier';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { currentContext, runWithActionContext, type ActionActor, type ActionContext } from '../action-context/action-context';
import { currentBookkeepingReason } from '../action-context/audit-coverage';
import { holdsNarrowedDecide, type PermissionService } from '../permissions/permission.service';
import { AfterCommitService } from '../permissions/after-commit.service';
import { ConflictAppException } from '../common/exceptions/conflict-app.exception';
import { ValidationAppException } from '@nathapp/nestjs-common';
import { ApprovalCommandRegistry } from './approval-command.registry';
import { ApprovalExecutionService, type RedeemCall } from './approval-execution.service';
import { approvalInputHash } from './approval-input';
import type { ApprovalDecisionRecord, ApprovalRequestRecord } from './domain/approval.domain';
import {
  ApprovalRedeemMismatchError, ApprovalRequestExpiredError, ApprovalRequestNotFoundError, ApprovalRequestNotPendingError,
} from './domain/approval.errors';
import { ToolInputError } from '../fleet/assistant/assistant-tool.types';
import { PrismaApprovalRequestRepository } from './prisma-approval-request.repository';
import { configurableTestCommand } from './test-helpers/test-approval-command';

const now = new Date('2026-11-05T09:00:00Z');
const input = { labelId: 'l1' };

function approved(patch: Partial<ApprovalRequestRecord> = {}): ApprovalRequestRecord {
  return {
    id: 'r1', permissionKey: 'label.delete', projectId: 'p1', actor: { type: 'AGENT', id: 'a1' },
    onBehalfOf: null, origin: 'mcp', correlationId: 'corr-1', input, inputHash: approvalInputHash(input),
    requiredMode: 'agent', policyId: null, onTimeout: 'reject', approverMustHoldAction: true,
    requireDistinctApprover: false, status: 'approved', satisfiedBy: 'human', approverType: 'USER', approverId: 'u1',
    expiresAt: new Date(now.getTime() + 1000), decidedAt: now, settledAt: null, result: null, createdAt: now, ...patch,
  };
}

function approving(patch: Partial<ApprovalDecisionRecord> = {}): ApprovalDecisionRecord {
  return {
    id: 'd1', requestId: 'r1', deciderType: 'USER', deciderId: 'u1', decision: 'approve',
    comment: null, decidedAt: now, params: null, ...patch,
  };
}

function setup(
  patch: Partial<ApprovalRequestRecord> = {},
  // The command the registry holds: a case that exercises a variant registers it under that pair.
  spec: { key: string; variant?: string } = { key: 'label.delete' },
) {
  const request = approved(patch);
  const state = { current: request };
  const reasons: Array<string | undefined> = [];
  const repo = {
    findById: vi.fn().mockImplementation(async () => state.current),
    lockById: vi.fn().mockImplementation(async () => state.current),
    findDecisions: vi.fn().mockResolvedValue([]),
    transition: vi.fn().mockImplementation(async (_id: string, _from: string, p: Partial<ApprovalRequestRecord>) => {
      reasons.push(currentBookkeepingReason());
      return { ...state.current, ...p };
    }),
  };
  const permissions = { effectiveKeys: vi.fn().mockResolvedValue(new Set(['label.delete'])) };
  const tx = { run: vi.fn((fn: () => Promise<unknown>) => fn()), getClient: vi.fn(), isInTransaction: vi.fn(() => true) };
  const registry = new ApprovalCommandRegistry();
  const test = configurableTestCommand(spec.key, spec.variant === undefined ? {} : { variant: spec.variant });
  registry.register(test.command);
  const events = { record: vi.fn().mockImplementation(async () => { reasons.push(currentBookkeepingReason()); }) };
  // The real deferral queue: the execution transaction owns it, exactly as it does in production.
  const afterCommit = new AfterCommitService();
  const service = new ApprovalExecutionService(tx as unknown as ITransactionManager,
    repo as unknown as PrismaApprovalRequestRepository, permissions as unknown as PermissionService, registry, events as never,
    afterCommit);
  return { request, state, repo, permissions, tx, registry, test, service, events, reasons, afterCommit };
}

describe('ApprovalExecutionService', () => {
  it('US-002 AC-1: returns approved redeem requests without parsing or running commands', async () => {
    const s = setup({ redeem: true });
    const execute = vi.spyOn(s.test.command, 'execute');
    const prepare = vi.fn(async () => vi.fn());
    s.test.command.prepare = prepare;
    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'approved', redeem: true });
    expect(s.test.state.calls).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(s.repo.transition).not.toHaveBeenCalled();
  });

  it('US-002 REG-1: validates pending status before returning for redeem requests', async () => {
    const s = setup({ redeem: true, status: 'pending' });
    const execute = vi.spyOn(s.test.command, 'execute');
    const prepare = vi.fn(async () => vi.fn());
    s.test.command.prepare = prepare;
    await expect(s.service.execute('r1', now)).rejects.toEqual(new ApprovalRequestNotPendingError('pending'));
    expect(s.test.state.calls).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(s.repo.transition).not.toHaveBeenCalled();
  });
  it('fails a global agent update after deletion/recreation and leaves the replacement untouched', async () => {
    const frozen = { slug: 'bot', agentId: 'original', patch: { name: 'renamed', status: 'PAUSED', maxConcurrentTickets: 1 } };
    const s = setup({ permissionKey: 'agent.update', projectId: null, variant: AGENT_ROUTE_VARIANTS.update,
      input: frozen, inputHash: approvalInputHash(frozen) });
    s.permissions.effectiveKeys.mockResolvedValue(new Set(['agent.update']));
    // The original has been deleted since opening the request. Its slug now belongs to this row.
    const replacement = { id: 'replacement', slug: 'bot', name: 'Replacement', status: 'ACTIVE',
      maxConcurrentTickets: 5, capabilities: [], createdAt: now, updatedAt: now };
    const before = { ...replacement };
    const repository = {
      findByIdScalar: vi.fn(async () => null),
      findBySlugScalar: vi.fn(async () => replacement),
      update: vi.fn(async (_slug: string, patch: object) => Object.assign(replacement, patch)),
      updateById: vi.fn(),
    };
    const audit = { audited: async (write: () => Promise<unknown>) => write() };
    const agents = new AgentsService(repository as never, {} as never, s.tx as never, {} as never,
      s.permissions as never, audit as never, s.afterCommit);
    new AgentRouteCommands(s.registry, agents,
      { forContext: async () => ({ actorType: 'agent', id: 'a1' }) } as never).onModuleInit();

    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'failed' });
    expect(repository.findByIdScalar).toHaveBeenCalledWith('original');
    expect(repository.update).not.toHaveBeenCalled();
    expect(repository.updateById).not.toHaveBeenCalled();
    expect(replacement).toEqual(before);
  });
  it.each([{ projectId: 'p1' }, { projectId: 'p1', slug: 'old-slug' }])(
    'executes ID-based project deletion without fencing an unused slug (%j)', async (frozen) => {
      const s = setup({ permissionKey: 'project.delete', variant: PROJECT_ROUTE_VARIANTS.delete,
        input: frozen, inputHash: approvalInputHash(frozen) });
      s.permissions.effectiveKeys.mockResolvedValue(new Set(['project.delete']));
      const softDeleteById = vi.fn().mockResolvedValue({ id: 'p1' });
      const loader = { forContext: vi.fn().mockResolvedValue({ actorType: 'agent', id: 'a1' }) };
      new ProjectRouteCommands(s.registry, { softDeleteById } as unknown as ProjectsService,
        loader as unknown as ActorPrincipalLoader, {} as never).onModuleInit();
      const fence = vi.fn().mockRejectedValue(new Error('project was renamed'));
      Object.assign(s.repo, { lockProjectSlug: fence });

      expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed', result: null });
      expect(fence).not.toHaveBeenCalled();
      expect(softDeleteById).toHaveBeenCalledExactlyOnceWith('p1');
    },
  );
  it.each(['project.update', 'ticket.create', 'ticket.update', 'ticket.assign', 'ticket.transition.start', 'comment.create', 'label.create', 'label.update', 'ticket.label.assign', 'ticket.link.add', 'member.add', 'invite.cancel'])(
    'fences %s against a renamed project and reused slug before mutation', async (key) => {
      const frozen = { slug: 'old-slug' };
      const variant = 'rest:identity-regression';
      const s = setup({ permissionKey: key, variant, input: frozen, inputHash: approvalInputHash(frozen) });
      s.permissions.effectiveKeys.mockResolvedValue(new Set([key]));
      const execute = vi.fn(async () => null);
      s.registry.register({ key, variant, parse: (value) => value, execute });
      const fence = vi.fn(async (projectId: string, slug: string) => {
        expect(s.tx.run).toHaveBeenCalled();
        expect(projectId).toBe('p1'); // the authorized identity, NOT the new owner of old-slug
        expect(slug).toBe('old-slug');
        const query = vi.fn(async (_sql: TemplateStringsArray, id: string) => {
          expect(id).toBe('p1');
          return [{ slug: 'renamed-p' }]; // Q now owns old-slug; P is still the locked target
        });
        const repository = new PrismaApprovalRequestRepository(s.tx as never, { client: { $queryRaw: query } } as never);
        await repository.lockProjectSlug(projectId, slug);
      });
      Object.assign(s.repo, { lockProjectSlug: fence });
      expect(await s.service.execute('r1', now)).toMatchObject({ status: 'failed' });
      expect(fence).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
    },
  );
  it.each([{ rows: [] }, { rows: [{ slug: 'renamed' }] }, { rows: [{ slug: 'old' }] }])('locks the immutable project row and validates its current slug (%j)', async ({ rows }) => {
    const s = setup();
    const query = vi.fn(async (sql: TemplateStringsArray, id: string) => {
      expect(sql.join('?')).toContain('WHERE "id" = ? AND "deletedAt" IS NULL FOR UPDATE');
      expect(id).toBe('p1');
      return rows;
    });
    const repository = new PrismaApprovalRequestRepository(s.tx as never, { client: { $queryRaw: query } } as never);
    if (rows[0]?.slug === 'old') await expect(repository.lockProjectSlug('p1', 'old')).resolves.toBeUndefined();
    else await expect(repository.lockProjectSlug('p1', 'old')).rejects.toThrow();
    expect(query).toHaveBeenCalledOnce();
  });
  it('prepares slow external work without a transaction or request lock, then executes atomically', async () => {
    const s = setup();
    let active = false;
    s.tx.run.mockImplementation(async (fn: () => Promise<unknown>) => {
      active = true;
      try { return await fn(); } finally { active = false; }
    });
    const mutation = vi.fn(async () => {
      expect(active).toBe(true);
      expect(s.repo.lockById).toHaveBeenCalled();
      return null;
    });
    s.test.command.prepare = async () => {
      expect(active).toBe(false);
      expect(s.repo.lockById).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(active).toBe(false);
      return mutation;
    };
    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed' });
    expect(mutation).toHaveBeenCalledTimes(1);
  });

  it('F2: queued execution does not repeat graphify prepare after the first execution settles', async () => {
    const frozen = { slug: 'alpha', projectId: 'p1', graph: { nodes: [{ id: 'n1', label: 'Frozen' }], links: [] } };
    const s = setup({ permissionKey: 'kb.graphify.import', variant: KB_ROUTE_VARIANTS.graphifyImport,
      input: frozen, inputHash: approvalInputHash(frozen) });
    s.permissions.effectiveKeys.mockResolvedValue(new Set(['kb.graphify.import']));
    s.repo.transition.mockImplementation(async (_id, _from, patch) => {
      s.state.current = { ...s.state.current, ...patch };
      return s.state.current;
    });
    Object.assign(s.repo, { lockProjectSlug: vi.fn() });
    let entered!: () => void;
    let release!: () => void;
    const importing = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const importGraphify = vi.fn(async () => {
      entered(); await resume;
      return { imported: 1, cleared: 0 };
    });
    const audited = vi.fn(async (work: () => Promise<unknown>) => work());
    new KbRouteCommands(s.registry, {} as never, { forContext: async () => ({ actorType: 'agent', id: 'a1' }) } as never,
      {} as never, { importGraphify } as never, { audited } as never).onModuleInit();
    const command = s.registry.get('kb.graphify.import', KB_ROUTE_VARIANTS.graphifyImport);
    if (!command) throw new Error('graphify command missing');
    const parse = vi.spyOn(command, 'parse');
    const first = s.service.execute('r1', now);
    await importing;
    // Attach rejection handling immediately: the duplicate should fail, not import again.
    const second = s.service.execute('r1', now).then(value => ({ value }), error => ({ error }));
    try {
      // Both calls passed the initial approved-status check; the second now waits for the slot.
      await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(2));
      expect(importGraphify).toHaveBeenCalledTimes(1);
    } finally { release(); }
    expect(await first).toMatchObject({ status: 'executed', result: { imported: 1, cleared: 0 } });
    expect(await second).toMatchObject({ error: expect.any(ApprovalRequestNotPendingError) });
    expect(importGraphify).toHaveBeenCalledTimes(1);
    expect(audited).toHaveBeenCalledTimes(1);
    expect(s.repo.transition).toHaveBeenCalledTimes(1);
    parse.mockRestore();
  });

  it.each(['settlement', 'commit', 'success'])('real VCS deletion preserves polling on %s failure', async (mode) => {
    const s = setup();
    const connection = { id: 'conn', projectId: 'p1', provider: 'github', repoOwner: 'acme', repoName: 'app' };
    let stored: typeof connection | null = connection;
    const polling = { unschedulePolling: vi.fn() };
    const vcs = new VcsConnectionService({
      findVcsConnectionByProjectId: async () => stored,
      findVcsConnectionByRepoId: async () => null,
      findVcsConnectionsByProjectId: async () => [],
      findVcsConnectionForRepo: async () => null,
      findProjectRepo: async () => null,
      findLatestSyncLogs: async () => [],
      deleteVcsConnectionById: async () => false,
      deleteVcsConnection: async () => { stored = null; },
    } as never, polling as never, {
      audited: async (fn: () => Promise<unknown>) => fn(),
    } as never, { providerFor: async () => undefined } as never);
    s.tx.run.mockImplementation(async (fn: () => Promise<unknown>) => {
      const before = stored;
      try {
        const result = await fn();
        if (mode === 'commit' && stored === null) throw new Error('commit failed');
        return result;
      } catch (error) { stored = before; throw error; }
    });
    if (mode === 'settlement') s.repo.transition.mockRejectedValueOnce(new Error('settlement failed'));
    s.test.command.execute = async () => { await vcs.delete('p1'); return null; };
    if (mode === 'commit') await expect(s.service.execute('r1', now)).rejects.toThrow('commit failed');
    else expect(await s.service.execute('r1', now)).toMatchObject({ status: mode === 'success' ? 'executed' : 'failed' });
    expect(stored).toEqual(mode === 'success' ? null : connection);
    expect(polling.unschedulePolling).toHaveBeenCalledTimes(mode === 'success' ? 1 : 0);
  });

  it.each(['create', 'check'] as const)('approved repo %s performs slow forge HTTP before opening the owning transaction', async (operation) => {
    const dto = { projectSlug: 'p', provider: 'github', owner: 'acme', name: 'app' };
    const frozen = operation === 'create' ? dto : { id: 'repo' };
    const s = setup({ permissionKey: `fleet.repo.${operation}`, variant: `rest:fleet-repos.${operation}`, input: frozen, inputHash: approvalInputHash(frozen) });
    s.permissions.effectiveKeys.mockResolvedValue(new Set([`fleet.repo.${operation}`]));
    let active = false;
    s.tx.run.mockImplementation(async (fn: () => Promise<unknown>) => {
      if (active) return fn();
      active = true;
      try { return await fn(); } finally { active = false; }
    });
    const repo = {
      findProject: vi.fn(async () => ({ id: 'p1' })),
      // US-004: the create answers the stored row, so the re-read carries the whole record.
      findById: vi.fn(async () => ({ id: 'repo', provider: 'github', owner: 'acme', name: 'app', githubInstallationId: 1n, createdAt: now })),
      create: vi.fn(async (data) => {
        expect(active).toBe(true);
        return { ...data, id: 'repo', createdAt: now };
      }),
    };
    const github = { verifyRepo: vi.fn(async () => {
      expect(active).toBe(false);
      expect(s.repo.lockById).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(active).toBe(false);
      return { owner: 'acme', name: 'app', defaultBranch: 'main', installationId: 1n };
    }) };
    const service = new FleetReposService(repo as never, github as never, {} as never, {} as never, {} as never,
      { gitlabBotName: 'koda-fleet' } as never, { record: vi.fn() } as never, s.tx as never, { record: vi.fn() } as never,
      { canHoldKey: vi.fn().mockResolvedValue(true) } as never, { webPublicUrl: null } as never, {} as never, {} as never, {} as never);
    new FleetRepoRouteCommands(s.registry, service, { forContext: async () => ({ id: 'a1' }) } as never, {} as never).onModuleInit();
    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed' });
    expect(repo.create).toHaveBeenCalledTimes(operation === 'create' ? 1 : 0);
    expect(github.verifyRepo).toHaveBeenCalledTimes(1);
  });

  it('B5: an approved CI rerun switch mints the token before opening the owning transaction', async () => {
    const frozen = { id: 'repo', patch: { enabled: true } };
    const s = setup({
      permissionKey: 'fleet.repo.ci.rerun', variant: 'rest:fleet-repos.ci-rerun',
      input: frozen, inputHash: approvalInputHash(frozen),
    });
    s.permissions.effectiveKeys.mockResolvedValue(new Set(['fleet.repo.ci.rerun']));
    // The transaction the engine owns, as the repository sees it: `active` is true only while it is open.
    let active = false;
    s.tx.run.mockImplementation(async (fn: () => Promise<unknown>) => {
      if (active) return fn();
      active = true;
      try { return await fn(); } finally { active = false; }
    });
    const current = {
      id: 'repo', projectId: 'p1', provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main',
      githubInstallationId: 7n, createdById: 'u1', createdAt: now, autoReview: false, autoReviewProfiles: [],
      autoReviewMaxCostUsd: '1.0000', autoReviewEnabledById: null, autoReviewEnabledByType: null,
      autoReviewEnabledAt: null, fixTrustDetectedChecks: false, fixAllowUnprotected: false, missionMerge: false,
      ciRerun: false, ciRerunEnabledAt: null, ciCheckedAt: null,
    };
    const repo = {
      findById: vi.fn(async () => current),
      lockById: vi.fn(async () => {
        expect(active).toBe(true);
        return current;
      }),
      updateCiRerun: vi.fn(async (_id: string, patch: { ciRerun: boolean; ciRerunEnabledAt: Date | null }) => {
        expect(active).toBe(true);
        return { ...current, ...patch };
      }),
    };
    const github = { mintCiRerunToken: vi.fn(async () => {
      // The probe runs with no transaction open and before the request's row lock: a slow forge call here
      // would otherwise hold the approval lock until the transaction expired.
      expect(active).toBe(false);
      expect(s.repo.lockById).not.toHaveBeenCalled();
      return { token: 'ghs_ci_rerun', expiresAt: now };
    }) };
    const audit = { record: vi.fn(async () => { expect(active).toBe(true); }) };
    const service = new FleetReposService(repo as never, github as never, {} as never, {} as never, {} as never,
      { gitlabBotName: 'koda-fleet' } as never, { record: vi.fn() } as never, s.tx as never, audit as never,
      { canHoldKey: vi.fn().mockResolvedValue(true) } as never, { webPublicUrl: null } as never, {} as never, {} as never, {} as never);
    new FleetRepoRouteCommands(s.registry, service, { forContext: async () => ({ id: 'a1' }) } as never, {} as never).onModuleInit();

    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed' });
    expect(github.mintCiRerunToken).toHaveBeenCalledTimes(1);
    expect(repo.updateCiRerun).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledTimes(1);
  });

  it('rechecks authority after preparation and does not mutate if it was revoked', async () => {
    const s = setup();
    const mutate = vi.fn(async () => null);
    s.test.command.prepare = async () => {
      s.permissions.effectiveKeys.mockResolvedValue(new Set());
      return mutate;
    };
    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'failed', result: { error: 'permission-revoked' } });
    expect(mutate).not.toHaveBeenCalled();
  });

  it('AC-6: accepts a narrowed decide key when rechecking an approval.decide request', async () => {
    const s = setup({ permissionKey: 'approval.decide' });
    const command = configurableTestCommand('approval.decide');
    s.registry.register(command.command);
    s.permissions.effectiveKeys.mockResolvedValue(new Set(['approval.decide@label.*']));

    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed' });
    expect(command.state.calls).toEqual([{ labelId: 'l1' }]);
  });

  it('AC-7: does not use a narrowed decide key to recheck label.delete', async () => {
    const s = setup();
    s.permissions.effectiveKeys.mockResolvedValue(new Set(['approval.decide@label.*']));

    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'failed', result: { error: 'permission-revoked' } });
    expect(s.test.state.calls).toEqual([]);
  });

  it('AC-8: identifies narrowed decide keys but not the bare decide key', () => {
    expect(holdsNarrowedDecide(new Set(['approval.decide@fleet.*']))).toBe(true);
    expect(holdsNarrowedDecide(new Set(['approval.decide']))).toBe(false);
  });

  describe('a command that authorises itself (B2)', () => {
    function selfAuthorising(patch: Partial<ApprovalRequestRecord> = {}) {
      const s = setup({ permissionKey: 'approval.decide', variant: 'rest:approvals.decide', ...patch });
      const decide = configurableTestCommand('approval.decide', { variant: 'rest:approvals.decide' });
      decide.command.skipKeyRecheck = true;
      s.registry.register(decide.command);
      // The requester may confirm its own `self`-mode request: it holds the inner action key only.
      s.permissions.effectiveKeys.mockResolvedValue(new Set(['label.delete']));
      return { s, decide };
    }

    it('runs the request the actor may only confirm, instead of refusing it as permission-revoked', async () => {
      const { s, decide } = selfAuthorising();

      expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed' });
      expect(decide.state.calls).toHaveLength(1);
      expect(s.permissions.effectiveKeys).not.toHaveBeenCalled();
    });

    it('still refuses a primary command when the actor no longer holds the key', async () => {
      const s = setup({ permissionKey: 'approval.decide' });
      const decide = configurableTestCommand('approval.decide');
      s.registry.register(decide.command);
      s.permissions.effectiveKeys.mockResolvedValue(new Set(['label.delete']));

      expect(await s.service.execute('r1', now)).toMatchObject({ status: 'failed', result: { error: 'permission-revoked' } });
      expect(decide.state.calls).toEqual([]);
    });
  });

  describe('the execution transaction owns the after-commit scope (B1)', () => {
    it('flushes a permission write’s deferred invalidation only after the transaction committed', async () => {
      const s = setup();
      const flushed: string[] = [];
      let committed = false;
      s.tx.run.mockImplementation(async (fn: () => Promise<unknown>) => {
        const value = await fn();
        committed = true;
        return value;
      });
      const execute = s.test.command.execute;
      s.test.command.execute = async (value) => {
        // What a role or binding command's service does inside this transaction: defer the drop.
        expect(s.afterCommit.defer(async () => { flushed.push(`committed=${committed}`); })).toBe(true);
        expect(flushed).toEqual([]);
        return execute(value);
      };

      expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed' });

      expect(flushed).toEqual(['committed=true']);
    });

    it('drops a deferred invalidation when the execution transaction rolled back', async () => {
      const s = setup();
      const flushed: string[] = [];
      s.test.command.execute = async () => {
        s.afterCommit.defer(async () => { flushed.push('flushed'); });
        throw new Error('boom');
      };

      expect(await s.service.execute('r1', now)).toMatchObject({ status: 'failed', result: { error: 'execution-failed' } });

      // Nothing was stored, so nothing may drop: the failed settlement transaction must not flush either.
      expect(flushed).toEqual([]);
      expect(s.tx.run).toHaveBeenCalledTimes(2);
    });

    /**
     * US-006 AC-14: the composition a ticket transition relies on. The command (the transition)
     * defers its PR/index task through this scope, and the task runs once the request is settled
     * executed — never before the commit, and only once.
     */
    it('US-006 AC-14: runs a task the command deferred, once, after the request settled executed', async () => {
      const s = setup();
      const ran: string[] = [];
      // Reads the row state the task sees: the settle must already be durable when it runs.
      s.repo.transition.mockImplementation(async (_id, _from, patch) => {
        s.state.current = { ...s.state.current, ...patch };
        return s.state.current;
      });
      const execute = s.test.command.execute;
      s.test.command.execute = async (value) => {
        expect(s.afterCommit.defer(async () => { ran.push(s.state.current.status); })).toBe(true);
        expect(ran).toEqual([]);
        return execute(value);
      };

      const settled = await s.service.execute('r1', now);

      expect(settled).toMatchObject({ status: 'executed' });
      expect(ran).toEqual(['executed']);
    });

    /**
     * US-006 AC-15: when the settle transition finds the request no longer approved, it rolls the
     * transaction back — and the task the transition deferred inside it is dropped with it.
     */
    it('US-006 AC-15: never runs the deferred task when the settle transition finds the request unapproved', async () => {
      const s = setup();
      const flushed: string[] = [];
      // The row lost its `approved` status under the lock: the settle transition matches nothing.
      s.repo.transition.mockResolvedValue(null);
      const execute = s.test.command.execute;
      s.test.command.execute = async (value) => {
        expect(s.afterCommit.defer(async () => { flushed.push('flushed'); })).toBe(true);
        return execute(value);
      };

      await expect(s.service.execute('r1', now)).rejects.toEqual(new ApprovalRequestNotPendingError('approved'));

      expect(flushed).toEqual([]);
    });
  });

  it('runs the command under the request context and settles it executed', async () => {
    const s = setup({ onBehalfOf: null });
    let seen: ActionContext | undefined;
    const run = s.test.command.execute;
    s.test.command.execute = async (value) => { seen = currentContext(); return run(value); };
    s.test.state.toResult = () => ({ deleted: 1 });

    const settled = await s.service.execute('r1', now);

    expect(s.test.state.calls).toEqual([{ labelId: 'l1' }]);
    expect(settled).toMatchObject({ status: 'executed', settledAt: now, result: { deleted: 1 } });
    expect(s.events.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'r1', status: 'executed' }));
    expect(seen).toEqual({
      actor: { type: 'AGENT', id: 'a1' }, origin: 'mcp', correlationId: 'corr-1',
      approval: { requiredMode: 'agent', satisfiedBy: 'human', approverType: 'USER', approverId: 'u1', requestId: 'r1' },
    });
    expect(s.repo.transition).toHaveBeenCalledExactlyOnceWith('r1', 'approved', { status: 'executed', settledAt: now, result: { deleted: 1 } });
    expect(s.reasons).toEqual(['approval.request-settle', 'approval.request-settle']);
  });

  it.each(['commit', 'rollback', 'commit-failure'] as const)('fleet publications and runner wakes follow settlement %s', async (outcome) => {
    const s = setup();
    const project = { publish: vi.fn() };
    const threads = { publish: vi.fn() };
    const publisher = new FleetJobLivePublisher(project as never, threads as never);
    const notifier = new RunnerNotifier();
    const woke = vi.fn();
    const waiting = notifier.wait('runner', 1000, async () => false).then(woke);
    let inTransaction = false;
    s.tx.run.mockImplementation(async (fn: () => Promise<unknown>) => {
      // Nested domain runs join the settlement transaction.
      if (inTransaction) return fn();
      inTransaction = true;
      try {
        const value = await fn();
        expect(project.publish).not.toHaveBeenCalled();
        expect(threads.publish).not.toHaveBeenCalled();
        expect(woke).not.toHaveBeenCalled();
        if (outcome === 'commit-failure') throw new Error('commit failed');
        return value;
      } finally { inTransaction = false; }
    });
    const original = s.test.command.execute;
    s.test.command.execute = async (value) => {
      await s.tx.run(async () => undefined);
      publisher.publish([{ ...publisher.event({ id: 'job', projectId: 'p1', state: 'RUNNING' }), threadEvents: [
        { id: 'thread-event', type: 'thread', threadId: 't1', at: now.toISOString() },
      ] }]);
      notifier.notify('runner');
      if (outcome === 'rollback') throw new Error('settlement rolled back');
      return original(value);
    };
    project.publish.mockImplementation(() => expect(inTransaction).toBe(false));
    if (outcome === 'commit-failure') await expect(s.service.execute('r1', now)).rejects.toThrow('commit failed');
    else expect(await s.service.execute('r1', now)).toMatchObject({ status: outcome === 'commit' ? 'executed' : 'failed' });
    await Promise.resolve();
    expect(project.publish).toHaveBeenCalledTimes(outcome === 'commit' ? 1 : 0);
    expect(threads.publish).toHaveBeenCalledTimes(outcome === 'commit' ? 1 : 0);
    if (outcome !== 'commit') {
      expect(woke).not.toHaveBeenCalled();
      notifier.notify('runner'); // release the test waiter, not a transaction effect
    }
    await waiting;
  });

  it('stores null when the command has no toResult', async () => {
    const s = setup();
    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed', result: null });
  });

  it.each(['pending', 'rejected', 'executed', 'failed'] as const)('refuses a %s request without running', async (status) => {
    const s = setup({ status });
    await expect(s.service.execute('r1', now)).rejects.toEqual(new ApprovalRequestNotPendingError(status));
    expect(s.test.state.calls).toEqual([]);
    expect(s.repo.transition).not.toHaveBeenCalled();
  });

  it('settles no-command when nothing is registered', async () => {
    const s = setup();
    const empty = new ApprovalExecutionService(s.tx as unknown as ITransactionManager,
      s.repo as unknown as PrismaApprovalRequestRepository, s.permissions as unknown as PermissionService, new ApprovalCommandRegistry(), s.events as never,
      s.afterCommit);
    expect(await empty.execute('r1', now)).toMatchObject({ status: 'failed', result: { error: 'no-command' }, settledAt: now });
    expect(s.reasons).toEqual(['approval.request-settle', 'approval.request-settle']);
    expect(s.events.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'r1', status: 'failed' }));
  });

  it('AC-11 (unit leg): a stored variant with no registered command settles no-command, never the primary', async () => {
    const s = setup({ variant: 'rest:gone' });

    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'failed', result: { error: 'no-command' } });
    expect(s.test.state.calls).toEqual([]);
  });

  it('AC-10 (unit leg): runs the variant command the request names, not the primary', async () => {
    const s = setup({ variant: 'rest:labels.delete' });
    const variant = configurableTestCommand('label.delete', { variant: 'rest:labels.delete' });
    s.registry.register(variant.command);

    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed' });
    expect(variant.state.calls).toEqual([{ labelId: 'l1' }]);
    expect(s.test.state.calls).toEqual([]);
  });

  it('settles input-hash-mismatch when the stored input changed', async () => {
    const s = setup({ input: { labelId: 'l2' } });
    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'failed', result: { error: 'input-hash-mismatch' } });
    expect(s.test.state.calls).toEqual([]);
  });

  it('settles permission-revoked without the key, and accepts the .own form', async () => {
    const s = setup();
    s.permissions.effectiveKeys.mockResolvedValue(new Set(['approval.decide']));
    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'failed', result: { error: 'permission-revoked' } });
    expect(s.permissions.effectiveKeys).toHaveBeenCalledWith({ type: 'AGENT', id: 'a1' }, { projectId: 'p1' });
    expect(s.test.state.calls).toEqual([]);

    const own = setup();
    own.permissions.effectiveKeys.mockResolvedValue(new Set(['label.delete.own']));
    expect(await own.service.execute('r1', now)).toMatchObject({ status: 'executed' });
  });

  it('re-checks the on-behalf-of principal at global scope for the assistant', async () => {
    const s = setup({ actor: { type: 'SYSTEM', id: 'assistant' }, onBehalfOf: { type: 'USER', id: 'u9' }, projectId: null });
    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed' });
    expect(s.permissions.effectiveKeys).toHaveBeenCalledWith({ type: 'USER', id: 'u9' }, 'global');
  });

  it('settles permission-revoked for an assistant request with no on-behalf-of principal', async () => {
    const s = setup({ actor: { type: 'SYSTEM', id: 'assistant' }, onBehalfOf: null });
    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'failed', result: { error: 'permission-revoked' } });
    expect(s.permissions.effectiveKeys).not.toHaveBeenCalled();
  });

  it('US-007 AC-8: runs a system ask without re-checking any principal key', async () => {
    const s = setup({ actor: { type: 'SYSTEM', id: 'runner' }, onBehalfOf: { type: 'USER', id: 'u1' } });

    const settled = await s.service.execute('r1', now);

    expect(settled).toMatchObject({ status: 'executed' });
    expect(s.permissions.effectiveKeys).not.toHaveBeenCalled();
    expect(s.test.state.calls).toEqual([{ labelId: 'l1' }]);
  });

  it('US-007 AC-8: runs a budget ask without re-checking any principal key', async () => {
    const s = setup({ actor: { type: 'SYSTEM', id: 'budget' }, onBehalfOf: null });

    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed' });
    expect(s.permissions.effectiveKeys).not.toHaveBeenCalled();
  });

  it('US-007 AC-9: still settles permission-revoked for an assistant request whose principal lost the key', async () => {
    const s = setup({ actor: { type: 'SYSTEM', id: 'assistant' }, onBehalfOf: { type: 'USER', id: 'u9' } });
    s.permissions.effectiveKeys.mockResolvedValue(new Set(['approval.decide']));

    const settled = await s.service.execute('r1', now);

    expect(settled).toMatchObject({ status: 'failed', result: { error: 'permission-revoked' } });
    expect(s.permissions.effectiveKeys).toHaveBeenCalledWith({ type: 'USER', id: 'u9' }, { projectId: 'p1' });
    expect(s.test.state.calls).toEqual([]);
  });

  it('settles invalid-input when the frozen input no longer parses', async () => {
    const s = setup();
    s.test.state.parseThrows = true;
    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'failed', result: { error: 'invalid-input' } });
    expect(s.test.state.calls).toEqual([]);
  });

  it('AC-2: executes a request approved without params with what parseDecision answers for no params', async () => {
    const s = setup();
    s.test.state.parseDecision = { calls: [], result: { remember: false }, throws: false };
    s.repo.findDecisions.mockResolvedValue([approving({ params: null })]);

    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed' });

    expect(s.test.state.parseDecision.calls).toEqual([{ decision: 'approve', params: undefined, input }]);
    expect(s.test.state.decisions).toEqual([{ remember: false }]);
  });

  it('AC-2: re-parses with no params when a timeout approval left no decision row', async () => {
    const s = setup();
    s.test.state.parseDecision = { calls: [], result: 'timeout', throws: false };
    s.repo.findDecisions.mockResolvedValue([]);

    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed' });
    expect(s.test.state.parseDecision.calls).toEqual([{ decision: 'approve', params: undefined, input }]);
    expect(s.test.state.decisions).toEqual(['timeout']);
  });

  it('AC-3: re-parses the approving decision params before the command runs', async () => {
    const s = setup();
    s.test.state.parseDecision = { calls: [], result: 'ok', throws: false };
    s.repo.findDecisions.mockResolvedValue([approving({ params: { remember: true } })]);

    await s.service.execute('r1', now);

    expect(s.repo.findDecisions).toHaveBeenCalledExactlyOnceWith('r1');
    expect(s.test.state.parseDecision.calls).toEqual([{ decision: 'approve', params: { remember: true }, input }]);
    expect(s.test.state.decisions).toEqual(['ok']);
  });

  it('AC-3: re-parses the last approving decision, ignoring earlier approvals and rejects', async () => {
    const s = setup();
    s.test.state.parseDecision = { calls: [], result: 'ok', throws: false };
    s.repo.findDecisions.mockResolvedValue([
      approving({ id: 'd1', params: { remember: true } }),
      approving({ id: 'd2', decision: 'reject', decidedAt: new Date(now.getTime() + 1), params: { reason: 'no' } }),
      approving({ id: 'd3', decidedAt: new Date(now.getTime() + 2), params: { remember: false } }),
    ]);

    await s.service.execute('r1', now);

    expect(s.test.state.parseDecision.calls).toEqual([{ decision: 'approve', params: { remember: false }, input }]);
  });

  it('AC-4: settles invalid-decision when the stored params no longer parse, without running', async () => {
    const s = setup();
    s.test.state.parseDecision = { calls: [], result: undefined, throws: true };
    s.repo.findDecisions.mockResolvedValue([approving({ params: { remember: true } })]);

    const settled = await s.service.execute('r1', now);

    expect(settled).toMatchObject({ status: 'failed', settledAt: now, result: { error: 'invalid-decision' } });
    expect(s.test.state.calls).toEqual([]);
    expect(s.test.state.decisions).toEqual([]);
    expect(s.repo.transition).toHaveBeenCalledExactlyOnceWith('r1', 'approved', {
      status: 'failed', settledAt: now, result: { error: 'invalid-decision' },
    });
    expect(s.reasons).toEqual(['approval.request-settle', 'approval.request-settle']);
  });

  it('AC-5: executes with an undefined decision without reading decisions when the command takes none', async () => {
    const s = setup();

    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed' });

    expect(s.test.state.decisions).toEqual([undefined]);
    expect(s.repo.findDecisions).not.toHaveBeenCalled();
  });

  it('AC-6: runs afterCommit once with the parsed input, the decision and the raw result', async () => {
    const s = setup();
    s.test.state.parseDecision = { calls: [], result: { remember: true }, throws: false };
    s.test.state.afterCommit = { calls: [], throws: null };
    s.test.state.toResult = () => ({ deleted: 1 });
    s.repo.findDecisions.mockResolvedValue([approving({ params: { remember: true } })]);

    const settled = await s.service.execute('r1', now);

    expect(settled).toMatchObject({ status: 'executed', result: { deleted: 1 } });
    expect(s.test.state.afterCommit.calls).toEqual([{ input, decision: { remember: true }, result: 'done' }]);
  });

  it('AC-7: runs afterCommit after the execution transaction resolved', async () => {
    const s = setup();
    s.test.state.afterCommit = { calls: [], throws: null };
    // Records how many afterCommit calls had happened when run() resolved: none, so the hook ran later.
    const atRunResolved: number[] = [];
    s.tx.run.mockImplementation(async (fn: () => Promise<unknown>) => {
      const value = await fn();
      atRunResolved.push(s.test.state.afterCommit?.calls.length ?? -1);
      return value;
    });

    expect(await s.service.execute('r1', now)).toMatchObject({ status: 'executed' });

    expect(atRunResolved).toEqual([0]);
    expect(s.tx.run).toHaveBeenCalledOnce();
    expect(s.test.state.afterCommit.calls).toHaveLength(1);
  });

  it('AC-8: a throwing afterCommit leaves the request executed and only warns', async () => {
    const s = setup();
    s.test.state.afterCommit = { calls: [], throws: new Error('requeue refused') };
    const warn = vi.spyOn(Logger.prototype, 'warn');
    warn.mockClear();

    const settled = await s.service.execute('r1', now);

    expect(settled).toMatchObject({ status: 'executed' });
    expect(s.repo.transition).toHaveBeenCalledExactlyOnceWith('r1', 'approved', expect.objectContaining({ status: 'executed' }));
    expect(s.test.state.afterCommit.calls).toHaveLength(1);
    expect(warn.mock.calls[0]?.[0]).toBe('approval request r1 after-commit failed: requeue refused');
  });

  it('AC-9: never runs afterCommit when the command fails and the request settles failed', async () => {
    const s = setup();
    s.test.state.afterCommit = { calls: [], throws: null };
    s.test.state.executeThrows = true;
    const warn = vi.spyOn(Logger.prototype, 'warn');
    warn.mockClear();

    const settled = await s.service.execute('r1', now);

    expect(settled).toMatchObject({ status: 'failed', result: { error: 'execution-failed', name: 'Error' } });
    expect(s.test.state.afterCommit.calls).toEqual([]);
    expect(warn.mock.calls[0]?.[0]).toBe('approval request r1 failed to execute: boom');
  });

  it('keeps a ToolInputError reason and detail in the failed result, and nothing else of the error', async () => {
    const s = setup();
    s.test.state.executeThrows = true;
    s.test.state.executeError = new ToolInputError('stale', 'owner/name');

    const settled = await s.service.execute('r1', now);

    expect(settled).toMatchObject({
      status: 'failed', result: { error: 'execution-failed', name: 'ToolInputError', reason: 'stale', detail: 'owner/name' },
    });
  });

  it('does not store the message of an arbitrary error', async () => {
    const s = setup();
    s.test.state.executeThrows = true;
    s.test.state.executeError = new TypeError('secret detail');

    const settled = await s.service.execute('r1', now);

    expect(settled?.result).toEqual({ error: 'execution-failed', name: 'TypeError' });
  });

  it('does not run when the locked re-read is no longer approved', async () => {
    const s = setup();
    s.repo.lockById.mockResolvedValue({ ...s.request, status: 'executed' });
    await expect(s.service.execute('r1', now)).rejects.toEqual(new ApprovalRequestNotPendingError('executed'));
    expect(s.test.state.calls).toEqual([]);
    expect(s.repo.transition).not.toHaveBeenCalled();
  });

  it('rolls back and settles failed in a second transaction when the command throws', async () => {
    const s = setup();
    s.test.state.executeThrows = true;
    const warn = vi.spyOn(Logger.prototype, 'warn');
    warn.mockClear();

    const settled = await s.service.execute('r1', now);

    expect(settled).toMatchObject({ status: 'failed', result: { error: 'execution-failed', name: 'Error' } });
    expect(s.tx.run).toHaveBeenCalledTimes(2);
    expect(s.repo.transition).toHaveBeenCalledExactlyOnceWith('r1', 'approved', {
      status: 'failed', settledAt: now, result: { error: 'execution-failed', name: 'Error' },
    });
    expect(s.reasons).toEqual(['approval.request-settle', 'approval.request-settle']);
    expect(s.events.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'r1', status: 'failed' }));
    expect(warn.mock.calls[0]?.[0]).toContain('r1');
  });

  it('does not convert a commit failure after the callback succeeded into execution-failed', async () => {
    const s = setup();
    const commitFailure = new Error('commit failed');
    s.tx.run.mockImplementation(async (fn: () => Promise<unknown>) => { await fn(); throw commitFailure; });

    await expect(s.service.execute('r1', now)).rejects.toBe(commitFailure);
    expect(s.tx.run).toHaveBeenCalledTimes(1);
    expect(s.repo.transition).toHaveBeenCalledTimes(1);
  });

  it('propagates a transaction-start failure without settling the request', async () => {
    const s = setup();
    const startFailure = new Error('cannot open transaction');
    s.tx.run.mockImplementationOnce(async () => { throw startFailure; });

    await expect(s.service.execute('r1', now)).rejects.toBe(startFailure);
    expect(s.test.state.calls).toEqual([]);
    expect(s.repo.transition).not.toHaveBeenCalled();
    expect(s.tx.run).toHaveBeenCalledTimes(1);
  });

  it('keeps a second execute out until a failed first one has settled, so the command runs once', async () => {
    const s = setup();
    // A transaction mock that serialises callbacks like the row lock does, and rolls back nothing else.
    let tail: Promise<unknown> = Promise.resolve();
    s.tx.run.mockImplementation((fn: () => Promise<unknown>) => {
      const next = tail.then(fn, fn);
      tail = next.catch(() => undefined);
      return next;
    });
    s.repo.transition.mockImplementation(async (_id: string, from: string, p: Partial<ApprovalRequestRecord>) => {
      if (s.state.current.status !== from) return null;
      s.state.current = { ...s.state.current, ...p };
      return s.state.current;
    });
    s.test.state.executeThrows = true;

    const results = await Promise.allSettled([s.service.execute('r1', now), s.service.execute('r1', now)]);

    expect(s.test.state.calls).toHaveLength(1);
    expect(results[0]).toMatchObject({ status: 'fulfilled', value: { status: 'failed', result: { error: 'execution-failed' } } });
    expect(results[1]).toMatchObject({ status: 'rejected' });
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(ApprovalRequestNotPendingError);
  });

  describe('US-004 — redeeming an approved redeem request', () => {
    const redeemInput = { name: 'a' };
    const requester = { type: 'AGENT' as const, id: 'a1' };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** The brief's fixture: an approved redeem request for `agent.create` opened by AGENT/a1 at rest. */
    function redeemFixture(patch: Partial<ApprovalRequestRecord> = {}) {
      const s = setup({
        permissionKey: 'agent.create', variant: 'rest:test.redeem', projectId: null, origin: 'rest',
        actor: requester, redeem: true, input: redeemInput, inputHash: approvalInputHash(redeemInput), ...patch,
      }, { key: 'agent.create', variant: 'rest:test.redeem' });
      s.test.state.redeem = { calls: [], drop: [], answer: null, withoutRedact: true, onlyWhenRedacted: false };
      return s;
    }

    function redeemCall(patch: Partial<RedeemCall> = {}): RedeemCall {
      return { key: 'agent.create', variant: 'rest:test.redeem', projectId: null, input: redeemInput, ...patch };
    }

    /** Runs the redemption in the caller's own action context, as the REST route does. */
    function asRequester<T>(call: () => Promise<T>, actor: ActionActor = requester): Promise<T> {
      return runWithActionContext({ actor, origin: 'rest' }, call);
    }

    /** The error a redemption threw, so a case asserts the answer instead of a rejection wrapper. */
    async function refusal(run: () => Promise<unknown>): Promise<unknown> {
      return run().catch((thrown: unknown) => thrown);
    }

    it.each([{ type: 'AGENT', id: 'a2' }, { type: 'USER', id: 'u1' }] as ActionActor[])(
      'AC-4: reads another principal\'s request (%j) as missing', async (actor) => {
        const s = redeemFixture();

        const error = await refusal(() => asRequester(() => s.service.redeem('r1', redeemCall(), now), actor));

        expect(error).toBeInstanceOf(ApprovalRequestNotFoundError);
        expect(s.test.state.calls).toEqual([]);
        expect(s.repo.transition).not.toHaveBeenCalled();
      });

    it('AC-5: refuses a request that is not a redeem request', async () => {
      const s = redeemFixture({ redeem: undefined });

      const error = await refusal(() => asRequester(() => s.service.redeem('r1', redeemCall(), now)));

      expect(error).toBeInstanceOf(ApprovalRedeemMismatchError);
      expect(s.test.state.calls).toEqual([]);
      expect(s.repo.transition).not.toHaveBeenCalled();
    });

    it.each([{ variant: 'rest:other' }, { key: 'agent.key.rotate' }, { projectId: 'p1' }] as Partial<RedeemCall>[])(
      'AC-6: refuses a call that is not the request\'s own pair (%j)', async (patch) => {
        const s = redeemFixture();

        const error = await refusal(() => asRequester(() => s.service.redeem('r1', redeemCall(patch), now)));

        expect(error).toBeInstanceOf(ApprovalRedeemMismatchError);
        expect(s.test.state.calls).toEqual([]);
        expect(s.repo.transition).not.toHaveBeenCalled();
      });

    it.each(['pending', 'executed'] as const)('AC-7: refuses a %s request', async (status) => {
      const s = redeemFixture({ status });

      const error = await refusal(() => asRequester(() => s.service.redeem('r1', redeemCall(), now)));

      expect(error).toBeInstanceOf(ApprovalRequestNotPendingError);
      expect((error as ApprovalRequestNotPendingError).status).toBe(status);
      expect(s.test.state.calls).toEqual([]);
    });

    it('AC-8: refuses a redemption at the end of the window', async () => {
      const s = redeemFixture({ expiresAt: now });

      const error = await refusal(() => asRequester(() => s.service.redeem('r1', redeemCall(), now)));

      expect(error).toBeInstanceOf(ApprovalRequestExpiredError);
      expect(s.test.state.calls).toEqual([]);
      expect(s.repo.transition).not.toHaveBeenCalled();
    });

    it('AC-9: refuses a body whose redacted form is not the stored input', async () => {
      const s = redeemFixture();
      s.test.state.redeem = { calls: [], drop: ['secret'], answer: null, withoutRedact: false, onlyWhenRedacted: false };
      const execute = vi.spyOn(s.test.command, 'execute');

      const error = await refusal(() =>
        asRequester(() => s.service.redeem('r1', redeemCall({ input: { name: 'b', secret: 's' } }), now)));

      expect(error).toBeInstanceOf(ApprovalRedeemMismatchError);
      expect(execute).not.toHaveBeenCalled();
      expect(s.repo.transition).not.toHaveBeenCalled();
    });

    it('AC-10: executes the re-sent body and answers the raw result', async () => {
      const s = redeemFixture();
      s.test.state.redeem = { calls: [], drop: ['secret'], answer: null, withoutRedact: false, onlyWhenRedacted: false };
      s.test.state.toResult = (result) => ({ stored: result });
      const sent = { name: 'a', secret: 's' };

      const redeemed = await asRequester(() => s.service.redeem('r1', redeemCall({ input: sent }), now));

      expect(s.test.state.calls).toEqual([sent]);
      expect(s.repo.transition).toHaveBeenCalledExactlyOnceWith('r1', 'approved', {
        status: 'executed', settledAt: now, result: { stored: 'done' },
      });
      expect(redeemed.request).toMatchObject({ id: 'r1', status: 'executed', result: { stored: 'done' } });
      expect(redeemed.result).toBe('done');
    });

    it('AC-11: settles failed and rejects with the command\'s own error', async () => {
      const s = redeemFixture();
      const conflict = new ConflictAppException({}, 'agents');
      s.test.command.execute = vi.fn().mockRejectedValue(conflict);

      const error = await refusal(() => asRequester(() => s.service.redeem('r1', redeemCall(), now)));

      expect(error).toBe(conflict);
      expect(s.repo.transition).toHaveBeenCalledExactlyOnceWith('r1', 'approved', {
        status: 'failed', settledAt: now, result: { error: 'execution-failed', name: conflict.name },
      });
    });

    it('AC-12: propagates the parse error and leaves the request approved', async () => {
      const s = redeemFixture();
      const invalid = new ValidationAppException({}, 'agents');
      const parse = vi.spyOn(s.test.command, 'parse').mockImplementation(() => { throw invalid; });
      const execute = vi.spyOn(s.test.command, 'execute');

      const error = await refusal(() => asRequester(() => s.service.redeem('r1', redeemCall(), now)));

      expect(error).toBe(invalid);
      expect(parse).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
      // No transition at all: the request stays approved for a corrected retry.
      expect(s.repo.transition).not.toHaveBeenCalled();
    });

    it('AC-13: runs afterCommit once with the raw result, after the request was executed', async () => {
      const s = redeemFixture();
      s.test.state.afterCommit = { calls: [], throws: null };
      // How many afterCommit calls had happened when the execution transaction resolved: none.
      const atResolved: number[] = [];
      s.tx.run.mockImplementation(async (fn: () => Promise<unknown>) => {
        const value = await fn();
        atResolved.push(s.test.state.afterCommit?.calls.length ?? -1);
        return value;
      });

      await asRequester(() => s.service.redeem('r1', redeemCall(), now));

      expect(s.test.state.afterCommit.calls).toEqual([{ input: redeemInput, decision: undefined, result: 'done' }]);
      expect(atResolved).toEqual([0]);
    });

    it('AC-15: settles failed and rejects with the prepare error without running the command', async () => {
      const s = redeemFixture();
      const conflict = new ConflictAppException({}, 'agents');
      s.test.command.prepare = vi.fn().mockRejectedValue(conflict);
      const execute = vi.spyOn(s.test.command, 'execute');

      const error = await refusal(() => asRequester(() => s.service.redeem('r1', redeemCall(), now)));

      expect(error).toBe(conflict);
      expect(execute).not.toHaveBeenCalled();
      expect(s.repo.transition).toHaveBeenCalledExactlyOnceWith('r1', 'approved', {
        status: 'failed', settledAt: now, result: { error: 'execution-failed', name: conflict.name },
      });
    });
  });
});

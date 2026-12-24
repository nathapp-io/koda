import type { KodaToolDescriptor } from '@nathapp/fleet-protocol';
import { gateDouble } from '../../../test/helpers/assistant-gate-double';
import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenAppException, NotFoundAppException } from '@nathapp/nestjs-common';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { ProjectAccessService } from '../../projects/project-access.service';
import { ApprovalGate } from '../../approvals/approval-gate.service';
import { ApprovalPolicyResolver } from '../../approvals/approval-policy.resolver';
import { ASSISTANT_ACTION_REQUEST_REPOSITORY } from './requests/assistant-action-request.domain';
import { AssistantModule } from './assistant.module';
import { AssistantToolExecutor } from './assistant-tool.executor';
import { MOCK_TOOL_DESCRIPTORS } from './koda-mock-tool-descriptors';
import { AssistantToolRegistry } from './assistant-tool.registry';
import { ToolActionError, ToolInputError, type AssistantTool, type ToolContext } from './assistant-tool.types';
import { ASSISTANT_TOOL_CALL_REPOSITORY, type AssistantToolCallRecord, type AssistantToolCallRepository, type ToolCallContext, type UserToolCallCreator } from './assistant-tool-call.domain';
import type { PermissionService } from '../../permissions/permission.service';
import { stableStringify } from '../sync/stable-json';

const GHP = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;

const context = (over: Partial<UserToolCallCreator> = {}): ToolCallContext => ({
  project: { id: 'p1', slug: 'web' },
  threadId: 't1',
  creator: { id: 'u1', email: 'u1@koda.test', role: 'MEMBER', disabled: false, ...over },
});

/** The repository stub for the tool-call ledger. */
function makeRepo(ctx: ToolCallContext | null) {
  const rows: AssistantToolCallRecord[] = [];
  const repo: AssistantToolCallRepository = {
    findAgentActor: vi.fn(async () => null), findProjectSlug: vi.fn(async () => null),
    findUserActor: vi.fn(async () => null),
    findByCall: vi.fn(async (jobId, toolCallId) => rows.find((r) => r.jobId === jobId && r.toolCallId === toolCallId) ?? null),
    record: vi.fn(async (row) => { rows.push(row); }),
    findCallContext: vi.fn(async () => ctx),
  };
  return { repo, rows };
}

/**
 * A `PermissionService` double (permissions P1 US-004): every key is allowed, except the ones named in `refused`.
 * The real decision is asserted in the executor's DB-backed specs; here the double is what tells the executor's
 * key check apart from its membership check.
 */
function permissionDouble(refused: readonly string[] = []) {
  return {
    can: vi.fn(async (_actor: unknown, key: string, _context?: unknown) => ({ allowed: !refused.includes(key), reason: 'granted' })),
  };
}

type PermissionsDouble = ReturnType<typeof permissionDouble>;

function makeTool(over: Partial<AssistantTool<string>> = {}): AssistantTool<string> {
  return {
    descriptor: { name: 'koda_fake', description: 'd', inputSchema: {} },
    key: 'ticket.read',
    parse: (input) => String(input),
    execute: vi.fn(async () => 'tool text'),
    ...over,
  };
}

/** The slugs a WORKSPACE thread's `project` argument can resolve to; anything else is a soft-deleted or unknown project. */
const PROJECT_IDS: Record<string, string> = { web: 'p1', b: 'p2' };

interface SetupOptions {
  creator?: Partial<UserToolCallCreator>;
  role?: string | null;
  membership?: Error;
  kind?: ToolCallContext['kind'];
  /** The permission decision the executor's key checks read (permissions P1 US-004); every key is allowed by default. */
  permissions?: PermissionsDouble;
  approvalMode?: 'human' | 'none';
}

interface Setup {
  executor: AssistantToolExecutor;
  rows: AssistantToolCallRecord[];
  repo: AssistantToolCallRepository;
  access: { findProjectIdBySlug: ReturnType<typeof vi.fn>; resolveMembership: ReturnType<typeof vi.fn> };
  permissions: PermissionsDouble;
  approval: ReturnType<typeof gateDouble>;
}

function setup(tool: AssistantTool<unknown> | null, opts: SetupOptions = {}): Setup {
  const { repo, rows } = makeRepo({ ...context(opts.creator), ...(opts.kind ? { kind: opts.kind } : {}) });
  const access = {
    findProjectIdBySlug: vi.fn(async (slug: string) => {
      const id = PROJECT_IDS[slug];
      if (!id) throw new NotFoundAppException({}, 'projects');
      return id;
    }),
    resolveMembership: vi.fn(async () => {
      if (opts.membership) throw opts.membership;
      return opts.role === undefined ? 'DEVELOPER' : opts.role;
    }),
  };
  const registry = new AssistantToolRegistry();
  if (tool) registry.register(tool as AssistantTool);
  const permissions = opts.permissions ?? permissionDouble();
  const approval = gateDouble(opts.approvalMode ?? 'human');
  const executor = new AssistantToolExecutor(
    registry, repo, access as unknown as ProjectAccessService, permissions as unknown as PermissionService, ...approval.deps);
  return { executor, rows, repo, access, permissions, approval };
}

const call = (over: Partial<{ jobId: string; toolCallId: string; name: string; input: unknown }> = {}) => ({
  jobId: 'j1', toolCallId: 'c1', name: 'koda_fake', input: { ref: 'WEB-1' }, ...over,
});

describe('AssistantToolExecutor', () => {
  it('AC-1: a member tool for a DEVELOPER creator returns the tool text', async () => {
    const { executor } = setup(makeTool());
    expect(await executor.execute(call())).toEqual({ content: 'tool text', isError: false });
  });

  it('AC-2: an unknown tool name throws NotFoundAppException with the fleet.assistantTool key', async () => {
    const { executor } = setup(makeTool());
    const error = await executor.execute(call({ name: 'koda_nope' })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotFoundAppException);
    expect(JSON.stringify(error)).toContain('fleet.assistantTool');
  });

  it('AC-3 and AC-19: a parse rejection answers invalid_input and never executes the tool', async () => {
    const tool = makeTool({ parse: () => { throw new ToolInputError('ref'); } });
    const { executor } = setup(tool);
    expect(await executor.execute(call())).toEqual({ content: 'invalid_input: ref', isError: true });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it('AC-4 and AC-16: a non-member creator is refused, the tool is not run and the row records forbidden', async () => {
    const tool = makeTool();
    const { executor, rows } = setup(tool, { membership: new ForbiddenAppException({}, 'projects') });
    expect(await executor.execute(call())).toEqual({ content: 'forbidden: koda_fake needs project membership on web', isError: true });
    expect(tool.execute).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'forbidden', isError: true, tool: 'koda_fake' });
  });

  it('AC-5: a disabled creator is refused', async () => {
    const tool = makeTool();
    const { executor } = setup(tool, { creator: { disabled: true } });
    expect(await executor.execute(call())).toEqual({ content: 'forbidden: the thread creator is disabled', isError: true });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it('AC-4 (US-004): a tool whose key is refused answers forbidden: <tool> needs <key> on <slug> and never runs', async () => {
    const tool = makeTool({ key: 'fleet.job.dispatch' });
    const { executor, permissions } = setup(tool, { permissions: permissionDouble(['fleet.job.dispatch']) });

    expect(await executor.execute(call())).toEqual({ content: 'forbidden: koda_fake needs fleet.job.dispatch on web', isError: true });
    expect(tool.execute).not.toHaveBeenCalled();
    // The check asks about the tool's own catalog key, in the project the call acts in.
    expect(permissions.can).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }), 'fleet.job.dispatch', { projectId: 'p1' });
  });

  it('also asks for the key of a member tool, so a member-only tool is not a bypass', async () => {
    const tool = makeTool({ key: 'ticket.read' });
    const { executor } = setup(tool, { permissions: permissionDouble(['ticket.read']) });

    expect(await executor.execute(call())).toEqual({ content: 'forbidden: koda_fake needs ticket.read on web', isError: true });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it('runs the same keyed tool for a creator the permission service allows', async () => {
    const tool = makeTool({ key: 'fleet.job.dispatch' });
    const { executor } = setup(tool, { role: 'DEVELOPER' });
    expect((await executor.execute(call())).isError).toBe(false);
  });

  it('AC-4: a global reader with MEMBER role and no ProjectMember row runs a member tool', async () => {
    const { executor, access } = setup(makeTool(), { creator: { role: 'MEMBER' }, role: 'ADMIN' });
    expect((await executor.execute(call())).isError).toBe(false);
    expect(access.resolveMembership).toHaveBeenCalledWith('p1', expect.objectContaining({ id: 'u1', role: 'MEMBER' }));
  });

  it('AC-8: a tool raising NotFoundAppException answers not_found', async () => {
    const tool = makeTool({ execute: async () => { throw new NotFoundAppException({}, 'tickets'); } });
    const { executor, rows } = setup(tool);
    expect(await executor.execute(call())).toEqual({ content: 'not_found', isError: true });
    expect(rows[0]?.outcome).toBe('not_found');
  });

  it('AC-9 and AC-18: an unexpected error answers error: <tool> failed and is logged with the job id', async () => {
    const tool = makeTool({ execute: async () => { throw new Error('db down'); } });
    const { executor, rows } = setup(tool);
    const logged = vi.spyOn(Logger.prototype, 'error');
    logged.mockClear();
    const result = await executor.execute(call());
    expect(result).toEqual({ content: 'error: koda_fake failed', isError: true });
    expect(result.content).not.toContain('db down');
    expect(logged).toHaveBeenCalled();
    expect(String(logged.mock.calls[0]?.[0])).toContain('j1');
    expect(rows[0]?.outcome).toBe('error');
  });

  it('AC-10: ctx.data masks secrets and fences the text', async () => {
    const tool = makeTool({ execute: async (ctx: ToolContext) => ctx.data(`secret ${GHP}`) });
    const { executor } = setup(tool);
    const { content } = await executor.execute(call());
    expect(content).toContain('<<koda-data-');
    expect(content).toContain('[masked]');
    expect(content).not.toContain('ghp_');
  });

  it('AC-10: each call gets a fresh 16-hex fence token', async () => {
    const tool = makeTool({ execute: async (ctx: ToolContext) => ctx.data('x') });
    const { executor } = setup(tool);
    const a = (await executor.execute(call({ toolCallId: 'a' }))).content.match(/<<koda-data-([0-9a-f]{16})>>/)?.[1];
    const b = (await executor.execute(call({ toolCallId: 'b' }))).content.match(/<<koda-data-([0-9a-f]{16})>>/)?.[1];
    expect(a).toBeDefined();
    expect(a).not.toBe(b);
  });

  it('passes the project, thread, actor and job to the tool context', async () => {
    let seen: ToolContext | undefined;
    const tool = makeTool({ execute: async (ctx: ToolContext) => { seen = ctx; return 'ok'; } });
    const { executor } = setup(tool, { role: 'DEVELOPER' });
    await executor.execute(call());
    expect(seen).toMatchObject({ projectId: 'p1', projectSlug: 'web', threadId: 't1', jobId: 'j1', actor: { id: 'u1', actorType: 'user' } });
  });

  it('AC-9 (US-004): a project tool runs with the caller principal itself, which carries no projectRole property', async () => {
    let seen: ToolContext | undefined;
    const tool = makeTool({ execute: async (ctx: ToolContext) => { seen = ctx; return 'ok'; } });
    const { executor, access, permissions } = setup(tool, { role: 'DEVELOPER' });

    await executor.execute(call());

    // The membership was resolved (the caller is admitted)…
    expect(access.resolveMembership).toHaveBeenCalledWith('p1', expect.objectContaining({ id: 'u1' }));
    // …but the actor the tool receives is the principal as it is, with no role decorating it.
    expect(seen?.actor).toMatchObject({ id: 'u1', actorType: 'user' });
    expect(Object.prototype.hasOwnProperty.call(seen?.actor, 'projectRole')).toBe(false);
    // The key check reads the same undecorated principal.
    expect(Object.prototype.hasOwnProperty.call(permissions.can.mock.calls[0]?.[0], 'projectRole')).toBe(false);
  });

  it('AC-11: a 40000-byte result is capped to 16384 bytes and ends with [truncated]', async () => {
    const line = `${'x'.repeat(79)}\n`;
    const tool = makeTool({ execute: async () => line.repeat(Math.ceil(40000 / line.length)).slice(0, 40000) });
    const { executor, rows } = setup(tool);
    const { content } = await executor.execute(call());
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(16384);
    expect(content.endsWith('[truncated]')).toBe(true);
    expect(rows[0]?.resultBytes).toBe(Buffer.byteLength(content));
  });

  it('stores the hash of the raw input, never the input', async () => {
    const { executor, rows } = setup(makeTool());
    await executor.execute(call({ input: { b: 1, a: { d: 2, c: 3 } } }));
    expect(rows[0]?.inputHash).toBe(createHash('sha256').update(stableStringify({ b: 1, a: { d: 2, c: 3 } })).digest('hex'));
    expect(JSON.stringify(rows[0])).not.toContain('"d":2');
  });

  it('AC-17: a stored toolCallId reused with another tool answers toolCallId reused and stores nothing new', async () => {
    const { executor, rows } = setup(makeTool());
    await executor.execute(call());
    const other = makeTool({ descriptor: { name: 'koda_other', description: 'd', inputSchema: {} } });
    const second = setup(other);
    second.rows.push(...rows);
    expect(await second.executor.execute(call({ name: 'koda_other' }))).toEqual({ content: 'invalid_input: toolCallId reused', isError: true });
    expect(second.rows).toHaveLength(1);
    expect(second.rows[0]?.tool).toBe('koda_fake');
  });

  it('replays a stored result without running anything else', async () => {
    const tool = makeTool();
    const { executor, access } = setup(tool);
    await executor.execute(call());
    access.resolveMembership.mockClear();
    expect(await executor.execute(call())).toEqual({ content: 'tool text', isError: false });
    expect(tool.execute).toHaveBeenCalledTimes(1);
    expect(access.resolveMembership).not.toHaveBeenCalled();
  });

  it('answers the stored result when the insert loses a unique-violation race', async () => {
    const tool = makeTool();
    const { repo, rows } = setup(tool);
    const { Prisma } = await import('../../generated/prisma/client');
    const winner: AssistantToolCallRecord = { actorType: 'user', actorId: 'u1', jobId: 'j1', threadId: 't1', projectId: 'p1', toolCallId: 'c1', tool: 'koda_fake', inputHash: createHash('sha256').update(stableStringify(call().input)).digest('hex'), outcome: 'ok', content: 'winner', isError: false, resultBytes: 6, durationMs: 1 };
    let lookups = 0;
    repo.findByCall = vi.fn(async () => (lookups++ === 0 ? null : winner));
    repo.record = vi.fn(async () => {
      throw new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x', meta: { target: 'AssistantToolCall_jobId_toolCallId_key' } });
    });
    const registry = new AssistantToolRegistry();
    registry.register(tool as AssistantTool);
    const executor = new AssistantToolExecutor(
      registry, repo, { resolveMembership: async () => 'DEVELOPER' } as unknown as ProjectAccessService,
      permissionDouble() as unknown as PermissionService, ...gateDouble().deps);
    expect(await executor.execute(call())).toEqual({ content: 'winner', isError: false });
    expect(rows).toHaveLength(0);
  });
});

const PREVIEW = 'Add a comment to WEB-1 "Fix login":\n\nhello';

/** A `kind: 'write'` tool: the executor previews it and proposes, and never calls `execute`. */
function makeWriteTool(over: Partial<AssistantTool<unknown>> = {}): AssistantTool<unknown> {
  return {
    descriptor: { name: 'koda_fake', description: 'd', inputSchema: {} },
    key: 'ticket.read',
    kind: 'write',
    parse: vi.fn((input: unknown) => input),
    preview: vi.fn(async () => PREVIEW),
    execute: vi.fn(async () => 'tool text'),
    ...over,
  };
}

/** A write-tool harness using the request gate. */
function writeSetup(
  over: Partial<AssistantTool<unknown>> = {},
  opts: SetupOptions = {},
  result?: { refused: true },
) {
  const tool = makeWriteTool(over);
  const base = setup(tool, opts);
  if (result?.refused) base.approval.links.countPendingInThread.mockResolvedValue(10);
  return { ...base, tool };
}

const ACTION_FLEET_JOB: Partial<AssistantTool<unknown>> = { key: 'fleet.job.dispatch' };
/** The harness option of every refused-write case: the dispatch key is not held in `web`. */
const refusedDispatch = (): SetupOptions => ({ permissions: permissionDouble(['fleet.job.dispatch']) });

describe('US-006 direct thread writes through the gate', () => {
  const opts = { approvalMode: 'none' as const };

  it('AC-3: calls gate directly without opening a transaction or locking the thread', async () => {
    const { executor, approval, tool } = writeSetup({}, opts);
    approval.gate.gate.mockResolvedValue({ status: 'executed', result: { text: 'direct result' } } as never);
    expect(await executor.execute(call())).toEqual({ content: 'direct result', isError: false });
    expect(approval.gate.gate).toHaveBeenCalledWith('ticket.read', {
      projectId: 'p1', threadId: 't1', jobId: 'j1', args: call().input,
    }, { projectId: 'p1' });
    expect(approval.tx.run).not.toHaveBeenCalled();
    expect(approval.links.lockThread).not.toHaveBeenCalled();
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it('AC-4: returns masked ToolActionError text as an error', async () => {
    const { executor, approval } = writeSetup({}, opts);
    approval.gate.gate.mockRejectedValue(new ToolActionError('linked SB-1 https://x\nfailed at link 2: not_found'));
    expect(await executor.execute(call())).toEqual({ content: 'linked SB-1 https://x\nfailed at link 2: not_found', isError: true });
  });

  it('AC-5: maps a missing target to not_found', async () => {
    const { executor, approval } = writeSetup({}, opts);
    approval.gate.gate.mockRejectedValue(new NotFoundAppException({}, 'tickets'));
    expect(await executor.execute(call())).toEqual({ content: 'not_found', isError: true });
  });

  it('AC-6: maps and logs an unexpected gate error', async () => {
    const { executor, approval } = writeSetup({}, opts);
    const error = new Error('broken');
    approval.gate.gate.mockRejectedValue(error);
    const logged = vi.spyOn(Logger.prototype, 'error'); logged.mockClear();
    expect(await executor.execute(call())).toEqual({ content: 'error: koda_fake failed', isError: true });
    expect(logged).toHaveBeenCalled();
    expect(logged.mock.calls[0]?.[1]).toBe(error.stack);
  });

  it('AC-7: treats a concurrent duplicate link insert as a successful pending answer', async () => {
    const { executor, approval } = writeSetup({}, opts);
    approval.gate.gate.mockResolvedValue({ status: 'pending', request: { id: 'request-7' } } as never);
    const { Prisma } = await import('../../generated/prisma/client');
    approval.links.insert.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('duplicate', {
      code: 'P2002', clientVersion: 'test', meta: { target: 'AssistantActionRequest_requestId_key' },
    }));
    approval.links.findByRequest.mockResolvedValueOnce(null).mockResolvedValue({ requestId: 'request-7' } as never);

    expect(await executor.execute(call())).toEqual({ content: 'pending request-7: awaiting approval; do not retry', isError: false });
    expect(approval.links.findByRequest).toHaveBeenCalledTimes(2);
  });

  it('AC-7: links a policy-race pending result without a transaction or cap check', async () => {
    const { executor, approval } = writeSetup({}, opts);
    approval.gate.gate.mockResolvedValue({ status: 'pending', request: { id: 'request-7' } } as never);
    expect(await executor.execute(call())).toEqual({ content: 'pending request-7: awaiting approval; do not retry', isError: false });
    expect(approval.links.insert).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'request-7', threadId: 't1', toolCallId: 'c1' }));
    expect(approval.links.countPendingInThread).not.toHaveBeenCalled();
    expect(approval.tx.run).not.toHaveBeenCalled();
    expect(approval.bus.publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'thread', threadId: 't1' }));
  });
});

describe('S5b 2a-D2: a write tool proposes instead of writing', () => {
  it('AC-2: a write tool never calls execute', async () => {
    const { executor, tool } = writeSetup();
    await executor.execute(call());
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it('AC-3: preview receives the parsed input and the call context', async () => {
    const parsed = { ref: 'WEB-1', body: 'hello' };
    const { executor, tool } = writeSetup({ parse: vi.fn(() => parsed) });
    await executor.execute(call());
    expect(tool.preview).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', projectSlug: 'web', threadId: 't1', jobId: 'j1' }), parsed);
  });

  it('AC-4: propose receives the text preview answered as the preview', async () => {
    const preview = vi.fn(async () => 'exactly this preview');
    const { executor, approval } = writeSetup({ preview });
    await executor.execute(call());
    expect(approval.links.insert).toHaveBeenCalledWith(expect.objectContaining({ preview: 'exactly this preview' }));
  });

  it('AC-5, AC-6 and AC-7: a WORKSPACE call proposes in the named project, without the project key, with the thread\'s own kind', async () => {
    const { executor, approval } = writeSetup({}, { kind: 'WORKSPACE' });
    await executor.execute(call({ input: { project: 'b', text: 'x' } }));
    expect(approval.gate.gate).toHaveBeenCalledWith('ticket.read', { projectId: 'p2', threadId: 't1', jobId: 'j1', args: { text: 'x' } }, { projectId: 'p2' });
  });

  it('AC-8 (US-004): a write tool whose key is refused never previews or proposes', async () => {
    const { executor } = writeSetup(ACTION_FLEET_JOB, refusedDispatch());
    const result = await executor.execute(call());
    expect(result.isError).toBe(true);
    expect(result.content.startsWith('forbidden:')).toBe(true);
  });

  it('AC-18 (US-004): the refusal names the tool, its catalog key and the project slug', async () => {
    const { executor } = writeSetup(ACTION_FLEET_JOB, refusedDispatch());
    expect(await executor.execute(call())).toEqual({ content: 'forbidden: koda_fake needs fleet.job.dispatch on web', isError: true });
  });

  it('AC-9 and AC-19: a refused write tool neither previews nor proposes', async () => {
    const { executor, tool, approval } = writeSetup(ACTION_FLEET_JOB, refusedDispatch());
    await executor.execute(call());
    expect(tool.preview).not.toHaveBeenCalled();
    expect(approval.gate.gate).not.toHaveBeenCalled();
  });

  it('AC-10: a preview raising NotFoundAppException answers not_found', async () => {
    const { executor, rows } = writeSetup({ preview: vi.fn(async () => { throw new NotFoundAppException({}, 'tickets'); }) });
    expect(await executor.execute(call())).toEqual({ content: 'not_found', isError: true });
    expect(rows[0]).toMatchObject({ outcome: 'not_found', isError: true });
  });

  it('AC-11: a preview that finds no target proposes nothing', async () => {
    const { executor, approval } = writeSetup({ preview: vi.fn(async () => { throw new NotFoundAppException({}, 'tickets'); }) });
    await executor.execute(call());
    expect(approval.gate.gate).not.toHaveBeenCalled();
  });

  it('AC-12 and AC-13: a proposed action answers pending, isError false, and the row records outcome pending', async () => {
    const { executor, rows } = writeSetup();
    expect(await executor.execute(call())).toEqual({ content: 'pending a1: awaiting approval; do not retry', isError: false });
    expect(rows[0]).toMatchObject({ outcome: 'pending', isError: false, tool: 'koda_fake' });
  });

  it('AC-14: at the per-thread cap the call answers refused', async () => {
    const { executor, rows } = writeSetup({}, {}, { refused: true });
    expect(await executor.execute(call())).toEqual({
      content: 'refused: 10 actions are pending in this thread; wait for the user to decide them', isError: true,
    });
    expect(rows[0]).toMatchObject({ outcome: 'refused', isError: true });
  });

  it('waiting writes reach the request gate', async () => {
    const { executor, approval } = setup(makeWriteTool());
    expect(await executor.execute(call())).toEqual({ content: 'pending a1: awaiting approval; do not retry', isError: false });
    expect(approval.gate.gate).toHaveBeenCalledTimes(1);
  });

  it('AC-16 and AC-17: a read tool still executes and never proposes', async () => {
    const tool = makeTool();
    const { executor, approval, rows } = setup(tool);
    expect(await executor.execute(call())).toEqual({ content: 'tool text', isError: false });
    expect(tool.execute).toHaveBeenCalledTimes(1);
    expect(approval.gate.gate).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ outcome: 'ok', isError: false });
  });

  it('an explicit kind: read is a read tool too', async () => {
    const tool = makeTool({ kind: 'read' });
    const { executor, approval } = setup(tool);
    await executor.execute(call());
    expect(tool.execute).toHaveBeenCalledTimes(1);
    expect(approval.gate.gate).not.toHaveBeenCalled();
  });
});

describe('waiting gate DI wiring', () => {
  let approval: ReturnType<typeof gateDouble>;
  let module: TestingModule;

  beforeEach(async () => {
    const { repo } = makeRepo(context());
    approval = gateDouble();
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, AssistantModule] })
      .overrideProvider(ApprovalGate).useValue(approval.gate)
      .overrideProvider(ApprovalPolicyResolver).useValue(approval.resolver)
      .overrideProvider(ASSISTANT_ACTION_REQUEST_REPOSITORY).useValue(approval.links)
      .overrideProvider(ASSISTANT_TOOL_CALL_REPOSITORY).useValue(repo)
      .overrideProvider(ProjectAccessService).useValue({ resolveMembership: async () => 'DEVELOPER' })
      .compile();
    await module.init();
  });

  afterEach(async () => {
    await module.close();
  });

  it('after init() a write tool call reaches ApprovalGate and answers pending', async () => {
    const tool = makeWriteTool();
    module.get(AssistantToolRegistry).register(tool);

    const result = await module.get(AssistantToolExecutor).execute(call());

    expect(approval.gate.gate).toHaveBeenCalledTimes(1);
    expect(approval.links.insert).toHaveBeenCalledWith(expect.objectContaining({ tool: 'koda_fake', preview: PREVIEW }));
    expect(result).toEqual({ content: 'pending a1: awaiting approval; do not retry', isError: false });
    expect(tool.execute).not.toHaveBeenCalled();
  });
});

describe('a read-kind tool that refuses inside execute (mocks-core)', () => {
  it.each([
    [new ToolActionError('mock tools need a thread ghp_abcdefghijklmnopqrstuvwxyz0123456789'), 'mock tools need a thread [masked]', 'error'],
    [new ToolInputError('html', 'not_html'), 'invalid_input: html: not_html', 'invalid_input'],
  ])('answers the refusal as data: %s', async (error, content, outcome) => {
    const { executor, rows } = setup(makeTool({ execute: async () => { throw error; } }));
    expect(await executor.execute(call())).toEqual({ content, isError: true });
    expect(rows[0]).toMatchObject({ outcome, isError: true });
  });

  it('hands the tool the call id of the provider', async () => {
    let seen: string | null | undefined;
    const { executor } = setup(makeTool({ execute: async (ctx: ToolContext) => { seen = ctx.toolCallId; return 'ok'; } }));
    await executor.execute(call({ toolCallId: 'call-7' }));
    expect(seen).toBe('call-7');
  });
});

describe('a tool that keeps less than its result in the audit row (mocks-core)', () => {
  const FULL = 'header\nthe whole page';
  const paged = (over: Partial<AssistantTool<string>> = {}) =>
    makeTool({ execute: vi.fn(async () => FULL), stored: (content) => `${content.split('\n')[0]} [not stored]`, ...over });

  it('answers the first execution in full and stores the short text', async () => {
    const { executor, rows } = setup(paged());

    expect(await executor.execute(call())).toEqual({ content: FULL, isError: false });
    expect(rows).toEqual([expect.objectContaining({ content: 'header [not stored]', resultBytes: Buffer.byteLength('header [not stored]') })]);
  });

  it('answers a replay with the stored text and does not run the tool again', async () => {
    const tool = paged();
    const { executor } = setup(tool);
    await executor.execute(call());

    expect(await executor.execute(call())).toEqual({ content: 'header [not stored]', isError: false });
    expect(tool.execute).toHaveBeenCalledTimes(1);
  });

  it('stores a refusal as it was answered', async () => {
    const tool = paged({ execute: async () => { throw new ToolActionError('that version was removed'); } });
    const { executor, rows } = setup(tool);

    expect(await executor.execute(call())).toEqual({ content: 'that version was removed', isError: true });
    expect(rows[0]).toMatchObject({ content: 'that version was removed' });
  });
});

/** mock-workspace-threads: a `thread` tool acts in the calling thread, in the thread's home project, for every kind. */
describe('AssistantToolExecutor thread-scope tools', () => {
  const [descriptor] = MOCK_TOOL_DESCRIPTORS as [KodaToolDescriptor];
  const name = descriptor.name;
  const threadTool = () => makeTool({
    descriptor,
    key: 'mock.create',
    keyFor: (kind) => (kind === 'WORKSPACE' ? 'mock.workspace.create' : 'mock.create'),
    scope: 'thread',
    parse: vi.fn((input: unknown) => input as string),
    execute: vi.fn(async (ctx: ToolContext) => `${ctx.threadKind} ${ctx.projectSlug} ${await ctx.can('mock.workspace.read')}`),
  });

  it.each(['REPO', 'PROJECT'] as const)('runs from a %s thread in the home project, after the membership check', async (kind) => {
    const tool = threadTool();
    const { executor, access, permissions } = setup(tool, { kind });

    expect(await executor.execute(call({ name, input: {} }))).toEqual({ content: `${kind} web true`, isError: false });
    expect(access.resolveMembership).toHaveBeenCalled();
    expect(permissions.can).toHaveBeenNthCalledWith(1, expect.anything(), 'mock.create', { projectId: 'p1' });
  });

  it('runs from a WORKSPACE thread with no membership check, its key and ctx.can asked with no project', async () => {
    const tool = threadTool();
    const { executor, access, permissions, rows } = setup(tool, { kind: 'WORKSPACE' });

    expect(await executor.execute(call({ name, input: {} }))).toEqual({ content: `WORKSPACE web true`, isError: false });
    expect(access.resolveMembership).not.toHaveBeenCalled();
    expect(access.findProjectIdBySlug).not.toHaveBeenCalled();
    expect(vi.mocked(permissions.can).mock.calls.map(([, key, context]) => [key, context]))
      .toEqual([['mock.workspace.create', {}], ['mock.workspace.read', {}]]);
    expect(rows[0]).toMatchObject({ projectId: 'p1', outcome: 'ok' });
  });

  it('refuses a WORKSPACE caller who does not hold the workspace key', async () => {
    const tool = threadTool();
    const { executor, permissions } = setup(tool, { kind: 'WORKSPACE' });
    vi.mocked(permissions.can).mockImplementation(async (_actor: unknown, key: string) =>
      ({ allowed: key !== 'mock.workspace.create', reason: 'not-granted' }) as never);

    expect(await executor.execute(call({ name, input: {} })))
      .toEqual({ content: `forbidden: ${name} needs mock.workspace.create`, isError: true });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it.each(['REPO', 'PROJECT', 'WORKSPACE'] as const)('refuses a project argument from a %s thread', async (kind) => {
    const tool = threadTool();
    const { executor, access, permissions } = setup(tool, { kind });

    expect(await executor.execute(call({ name, input: { project: 'web' } })))
      .toEqual({ content: 'invalid_input: project', isError: true });
    expect(tool.parse).not.toHaveBeenCalled();
    expect(tool.execute).not.toHaveBeenCalled();
    expect(access.findProjectIdBySlug).not.toHaveBeenCalled();
    expect(permissions.can).not.toHaveBeenCalled();
  });

  it('refuses a caller outside a thread (MCP)', async () => {
    const tool = threadTool();
    const { executor, access, permissions } = setup(tool);
    const caller = {
      principal: { actorType: 'user', id: 'u1' } as never, disabled: false, origin: { kind: 'mcp' } as const,
    };

    expect(await executor.executeFor(caller, { name, input: { project: 'web' } }))
      .toEqual({ content: `invalid_input: ${name} needs a thread`, isError: true });
    expect(tool.execute).not.toHaveBeenCalled();
    expect(access.findProjectIdBySlug).not.toHaveBeenCalled();
    expect(permissions.can).not.toHaveBeenCalled();
  });
});

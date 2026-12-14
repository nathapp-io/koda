import type { ITransactionManager } from '@nathapp/nestjs-data';
import { ApprovalGate } from './approval-gate.service';
import { ApprovalCommandRegistry } from './approval-command.registry';
import { approvalInputHash } from './approval-input';
import { DEFAULT_APPROVAL_TIMEOUT_SEC, type ApprovalPolicyRecord, type ApprovalRequestRecord } from './domain/approval.domain';
import type { PendingApprovalMatch } from './prisma-approval-request.repository';
import { UnregisteredApprovalCommandError } from './domain/approval.errors';
import type { ResolvedApproval } from './approval-policy.resolver';
import { configurableTestCommand, type TestRedeemState } from './test-helpers/test-approval-command';
import { currentBookkeepingReason } from '../action-context/audit-coverage';
import { currentContext, runWithActionContext, type ActionActor, type ActionApproval } from '../action-context/action-context';

const input = { labelId: 'l1' };
const opts = { projectId: 'p1' };
const now = new Date('2026-11-05T09:00:00Z');

const storedRequest = (patch: Partial<ApprovalRequestRecord> = {}): ApprovalRequestRecord => ({
  id: 'request-1', permissionKey: 'label.delete', projectId: 'p1', actor: { type: 'AGENT', id: 'a1' },
  onBehalfOf: null, origin: 'rest', correlationId: 'correlation', input, inputHash: 'hash',
  requiredMode: 'agent', policyId: null, onTimeout: 'reject', approverMustHoldAction: true,
  requireDistinctApprover: false, status: 'pending', satisfiedBy: null, approverType: null, approverId: null,
  expiresAt: now, decidedAt: null, settledAt: null, result: null, createdAt: now, ...patch,
});

describe('ApprovalGate', () => {
  let registry: ApprovalCommandRegistry;
  let testCommand: ReturnType<typeof configurableTestCommand>;
  let resolve: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<ResolvedApproval>>>;
  let requests: {
    create: ReturnType<typeof vi.fn<(record: ApprovalRequestRecord) => Promise<ApprovalRequestRecord>>>;
    findPendingDuplicate: ReturnType<typeof vi.fn<(match: PendingApprovalMatch, now: Date) => Promise<ApprovalRequestRecord | null>>>;
    transition: ReturnType<typeof vi.fn<(id: string, from: string, patch: Partial<ApprovalRequestRecord>) => Promise<ApprovalRequestRecord | null>>>;
    captureTicketBefore: ReturnType<typeof vi.fn<(record: ApprovalRequestRecord) => Promise<void>>>;
  };
  let transactions: { run: ReturnType<typeof vi.fn> };
  let gate: ApprovalGate;
  let events: { record: ReturnType<typeof vi.fn> };
  const asActor = <T>(actor: ActionActor, fn: () => T) => runWithActionContext({ actor, origin: 'rest' }, fn);
  const agent = <T>(fn: () => T) => asActor({ type: 'AGENT', id: 'a1' }, fn);

  beforeEach(() => {
    registry = new ApprovalCommandRegistry();
    testCommand = configurableTestCommand('label.delete');
    registry.register(testCommand.command);
    resolve = vi.fn().mockResolvedValue({ mode: 'none', floor: 'none', policy: null, source: 'default' });
    requests = {
      create: vi.fn(async (record: ApprovalRequestRecord) => record),
      findPendingDuplicate: vi.fn().mockResolvedValue(null),
      transition: vi.fn().mockResolvedValue(null),
      captureTicketBefore: vi.fn().mockResolvedValue(undefined),
    };
    transactions = { run: vi.fn(<T>(fn: () => Promise<T>) => fn()) };
    events = { record: vi.fn().mockResolvedValue(undefined) };
    gate = new ApprovalGate(registry, { resolve }, requests, transactions as unknown as ITransactionManager, events as never);
  });
  const untouched = () => {
    expect(resolve).not.toHaveBeenCalled();
    expect(testCommand.state.calls).toEqual([]);
    expect(requests.findPendingDuplicate).not.toHaveBeenCalled();
    expect(requests.create).not.toHaveBeenCalled();
  };
  it('AC-1: refuses an unregistered key before checking context', async () => {
    gate = new ApprovalGate(new ApprovalCommandRegistry(), { resolve }, requests, transactions as unknown as ITransactionManager, events as never);
    await expect(gate.gate('label.delete', input, opts)).rejects.toEqual(new UnregisteredApprovalCommandError('label.delete'));
    untouched();
  });
  it('AC-2: requires an action context before parsing', async () => {
    testCommand.state.parseThrows = true;
    await expect(gate.gate('label.delete', input, opts)).rejects.toThrow('approval gate needs an action context');
    untouched();
  });
  it.each([
    ['AC-3', { type: 'RUNNER', id: 'r1' }],
    ['AC-11', { type: 'SYSTEM', id: 'assistant' }],
    ['AC-13', { type: 'SYSTEM', id: 'approval' }],
  ] as const)('%s: refuses unsupported actors before parsing', async (_ac, actor) => {
    testCommand.state.parseThrows = true;
    await expect(asActor(actor, () => gate.gate('label.delete', input, opts))).rejects.toThrow(`approval gate cannot gate actor ${actor.type}/${actor.id}`);
    untouched();
  });
  it.each([
    [{ type: 'USER', id: 'u1' }, { type: 'USER', id: 'u1' }],
    [{ type: 'AGENT', id: 'a1' }, { type: 'AGENT', id: 'a1' }],
  ] as const)('derives the resolver subject from %j', async (actor, subject) => {
    await asActor(actor, () => gate.gate('label.delete', input, opts));
    expect(resolve).toHaveBeenCalledExactlyOnceWith({ key: 'label.delete', projectId: 'p1', subject });
    expect(requests.create).not.toHaveBeenCalled();
  });
  it('AC-4: resolves the assistant rather than its on-behalf-of principal', async () => {
    await runWithActionContext({ actor: { type: 'SYSTEM', id: 'assistant' }, onBehalfOf: { type: 'USER', id: 'u9' }, origin: 'thread' }, () => gate.gate('label.delete', input, opts));
    expect(resolve).toHaveBeenCalledExactlyOnceWith({ key: 'label.delete', projectId: 'p1', subject: { type: 'ASSISTANT', id: 'assistant' } });
  });
  it('AC-8: requires project scope before resolution', async () => {
    await expect(agent(() => gate.gate('label.delete', input, { projectId: null }))).rejects.toThrow('approval gate needs a project for key label.delete');
    untouched();
  });
  it.each([['AC-10', undefined], ['AC-12', null]] as const)('%s: refuses absent parsed input before scope checking', async (_ac, value) => {
    vi.spyOn(testCommand.command, 'parse').mockReturnValue(value as unknown as Record<string, string>);
    await expect(agent(() => gate.gate('label.delete', input, { projectId: null }))).rejects.toThrow('approval command parse returned no input: label.delete');
    untouched();
  });
  it('propagates parse errors without resolving or executing', async () => {
    const error = new TypeError('bad input');
    vi.spyOn(testCommand.command, 'parse').mockImplementation(() => { throw error; });
    await expect(agent(() => gate.gate('label.delete', input, opts))).rejects.toBe(error);
    untouched();
  });
  it.each([
    ['AC-5', 'USER', 'agent', { requiredMode: 'agent', satisfiedBy: 'human', approverType: 'USER', approverId: 'u1' }],
    ['AC-6', 'AGENT', 'none', { requiredMode: 'none', satisfiedBy: 'none' }],
    ['AC-7', 'USER', 'none', { requiredMode: 'none', satisfiedBy: 'none' }],
    ['AC-9', 'USER', 'human', { requiredMode: 'human', satisfiedBy: 'human', approverType: 'USER', approverId: 'u1' }],
  ] as const)('%s: runs now with scoped approval and restores the outer context', async (_ac, type, mode, approval) => {
    resolve.mockResolvedValue({ mode, floor: 'none', policy: null, source: 'default' });
    let executionApproval: ActionApproval | undefined;
    const execute = testCommand.command.execute;
    vi.spyOn(testCommand.command, 'execute').mockImplementation(async (parsed) => {
      await Promise.resolve();
      executionApproval = currentContext()?.approval;
      expect(currentContext()).toMatchObject({ actor: { type, id: type === 'USER' ? 'u1' : 'a1' }, origin: 'rest', correlationId: 'correlation' });
      return execute(parsed);
    });
    await runWithActionContext({ actor: { type, id: type === 'USER' ? 'u1' : 'a1' }, origin: 'rest', correlationId: 'correlation' }, async () => {
      const outer = currentContext();
      expect(await gate.gate('label.delete', input, opts)).toEqual({ status: 'executed', result: 'done', approval });
      expect(currentContext()).toBe(outer);
    });
    expect(executionApproval).toEqual(approval);
    expect(testCommand.state.calls).toEqual([input]);
    expect(events.record).not.toHaveBeenCalled();
    expect(requests.findPendingDuplicate).not.toHaveBeenCalled();
    expect(requests.create).not.toHaveBeenCalled();
  });

  it('opens a pending request with the frozen input, hash and default snapshot', async () => {
    resolve.mockResolvedValue({ mode: 'agent', floor: 'none', policy: null, source: 'default' });
    requests.create.mockImplementation(async (record: ApprovalRequestRecord) => {
      expect(currentBookkeepingReason()).toBe('approval.request-open');
      return record;
    });
    transactions.run.mockImplementation(<T>(fn: () => Promise<T>) => fn().then((result) => {
      expect(events.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'pending' }));
      return result;
    }));

    const outcome = await runWithActionContext(
      { actor: { type: 'AGENT', id: 'a1' }, origin: 'rest', correlationId: 'correlation' },
      () => gate.gate('label.delete', input, opts, now),
    );

    expect(outcome).toMatchObject({ status: 'pending', request: { id: expect.any(String) } });
    expect(requests.findPendingDuplicate).toHaveBeenCalledExactlyOnceWith({
      actorType: 'AGENT', actorId: 'a1', onBehalfOfType: null, onBehalfOfId: null,
      permissionKey: 'label.delete', projectId: 'p1', inputHash: approvalInputHash(input), variant: null,
    }, now);
    expect(transactions.run).toHaveBeenCalledTimes(1);
    expect(requests.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      permissionKey: 'label.delete', projectId: 'p1', actor: { type: 'AGENT', id: 'a1' }, onBehalfOf: null,
      origin: 'rest', correlationId: 'correlation', input: { labelId: 'l1' },
      inputHash: approvalInputHash(input), status: 'pending', requiredMode: 'agent', policyId: null,
      satisfiedBy: null, approverType: null, approverId: null, onTimeout: 'reject',
      approverMustHoldAction: true, requireDistinctApprover: false,
      expiresAt: new Date(now.getTime() + DEFAULT_APPROVAL_TIMEOUT_SEC * 1000),
    }));
    expect(testCommand.state.calls).toEqual([]);
    expect(events.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'pending', permissionKey: 'label.delete' }));
    // AC-8 (unit leg): a primary request carries no variant, not a variant set to null.
    expect('variant' in (requests.create.mock.calls[0]?.[0] ?? {})).toBe(false);
  });

  it('opens a request for a human when the route asks even for humans', async () => {
    resolve.mockResolvedValue({ mode: 'agent', floor: 'none', policy: null, source: 'default' });

    const outcome = await runWithActionContext(
      { actor: { type: 'USER', id: 'u1' }, origin: 'rest', correlationId: 'correlation' },
      () => gate.gate('label.delete', input, { ...opts, askEvenForHumans: true }, now),
    );

    expect(outcome).toMatchObject({ status: 'pending', request: { actor: { type: 'USER', id: 'u1' } } });
    expect(requests.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      permissionKey: 'label.delete', actor: { type: 'USER', id: 'u1' }, requiredMode: 'agent',
    }));
    expect(testCommand.state.calls).toEqual([]);
  });

  it('returns the still-pending duplicate instead of opening a second request', async () => {
    resolve.mockResolvedValue({ mode: 'agent', floor: 'none', policy: null, source: 'default' });
    const existing = storedRequest();
    requests.findPendingDuplicate.mockResolvedValue(existing);

    await expect(agent(() => gate.gate('label.delete', input, opts, now)))
      .resolves.toEqual({ status: 'pending', request: existing });
    expect(requests.create).not.toHaveBeenCalled();
    expect(events.record).not.toHaveBeenCalled();
    expect(testCommand.state.calls).toEqual([]);
  });

  it('snapshots the resolved policy settings and timeout onto the request', async () => {
    const policy: ApprovalPolicyRecord = {
      id: 'policy-1', selector: 'p1|label.delete|all', projectId: 'p1', permissionPattern: 'label.delete',
      principalType: null, roleId: null, principalId: null, mode: 'self', timeoutSec: 600,
      onTimeout: 'approve', requiredApprovals: 1, approverMustHoldAction: false, requireDistinctApprover: true,
      updatedByType: 'USER', updatedById: 'u1', createdAt: now, updatedAt: now,
    };
    resolve.mockResolvedValue({ mode: 'self', floor: 'none', policy, source: 'policy' });

    await agent(() => gate.gate('label.delete', input, opts, now));

    expect(requests.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      requiredMode: 'self', policyId: 'policy-1', onTimeout: 'approve',
      approverMustHoldAction: false, requireDistinctApprover: true,
      expiresAt: new Date(now.getTime() + 600_000),
    }));
  });

  it('hashes the frozen snapshot it stores, not the raw parsed value', async () => {
    resolve.mockResolvedValue({ mode: 'agent', floor: 'none', policy: null, source: 'default' });
    // The test command's parse only accepts string members; the gate's contract is any JSON value.
    vi.spyOn(testCommand.command, 'parse').mockImplementation((value) => value as Record<string, string>);

    await agent(() => gate.gate('label.delete', { amount: new Number(7) }, opts, now));

    const created = requests.create.mock.calls[0]?.[0];
    expect(created?.input).toEqual({ amount: 7 });
    expect(created?.inputHash).toBe(approvalInputHash(created?.input));
    expect(created?.inputHash).not.toBe(approvalInputHash({ amount: new Number(8) }));
  });

  it('defaults the clock to the current time when the caller passes none', async () => {
    resolve.mockResolvedValue({ mode: 'agent', floor: 'none', policy: null, source: 'default' });
    const before = Date.now();

    await agent(() => gate.gate('label.delete', input, opts));

    const created = requests.create.mock.calls[0]?.[0];
    expect(created?.expiresAt.getTime()).toBeGreaterThanOrEqual(before + DEFAULT_APPROVAL_TIMEOUT_SEC * 1000);
    expect(requests.findPendingDuplicate).toHaveBeenCalledWith(expect.anything(), expect.any(Date));
    expect(testCommand.state.calls).toEqual([]);
  });

  it('keys the duplicate lookup on the on-behalf-of principal of an assistant call', async () => {
    resolve.mockResolvedValue({ mode: 'human', floor: 'none', policy: null, source: 'default' });

    await runWithActionContext(
      { actor: { type: 'SYSTEM', id: 'assistant' }, onBehalfOf: { type: 'USER', id: 'u8' }, origin: 'thread' },
      () => gate.gate('label.delete', input, opts, now),
    );

    expect(requests.findPendingDuplicate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      actorType: 'SYSTEM', actorId: 'assistant', onBehalfOfType: 'USER', onBehalfOfId: 'u8',
    }), now);
    expect(requests.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      actor: { type: 'SYSTEM', id: 'assistant' }, onBehalfOf: { type: 'USER', id: 'u8' },
      origin: 'thread', requiredMode: 'human',
    }));
  });

  it('AC-14: refuses a variant pair with no command before resolving or opening a request', async () => {
    registry.register(configurableTestCommand('label.delete', { variant: 'rest:labels.delete' }).command);

    await expect(agent(() => gate.gate('label.delete', input, { ...opts, variant: 'rest:none' }, now)))
      .rejects.toEqual(new UnregisteredApprovalCommandError('label.delete'));
    expect(resolve).not.toHaveBeenCalled();
    expect(requests.findPendingDuplicate).not.toHaveBeenCalled();
    expect(requests.create).not.toHaveBeenCalled();
  });

  describe('US-001 — minimum approval mode', () => {
    const gateMin = (mode: ResolvedApproval['mode'], source: ResolvedApproval['source']) => {
      resolve.mockResolvedValue({ mode, floor: 'none', policy: null, source });
      return agent(() => gate.gate('label.delete', input, { ...opts, minMode: 'agent' }, now));
    };

    it('AC-1: raises a default none mode to agent for an agent actor', async () => {
      await expect(gateMin('none', 'default')).resolves.toMatchObject({
        status: 'pending', request: { requiredMode: 'agent' },
      });
      expect(requests.create).toHaveBeenCalledWith(expect.objectContaining({ requiredMode: 'agent' }));
    });

    it('AC-2: drops a weaker policy when the minimum raises its mode', async () => {
      const policy: ApprovalPolicyRecord = {
        id: 'p-1', selector: 'x', projectId: 'p1', permissionPattern: 'label.delete', principalType: null,
        roleId: null, principalId: null, mode: 'self', timeoutSec: 600, onTimeout: 'approve',
        requiredApprovals: 1, approverMustHoldAction: false, requireDistinctApprover: true,
        updatedByType: 'USER', updatedById: 'u1', createdAt: now, updatedAt: now,
      };
      resolve.mockResolvedValue({ mode: 'self', floor: 'none', policy, source: 'policy' });
      await agent(() => gate.gate('label.delete', input, { ...opts, minMode: 'agent' }, now));
      expect(requests.create).toHaveBeenCalledWith(expect.objectContaining({
        requiredMode: 'agent', policyId: null, onTimeout: 'reject',
        approverMustHoldAction: true, requireDistinctApprover: false,
        expiresAt: new Date(now.getTime() + DEFAULT_APPROVAL_TIMEOUT_SEC * 1000),
      }));
    });

    it('AC-3: preserves the existing no-minimum none path', async () => {
      await expect(agent(() => gate.gate('label.delete', input, opts, now))).resolves.toMatchObject({
        status: 'executed', approval: { requiredMode: 'none' },
      });
      expect(testCommand.state.calls).toEqual([input]);
    });

    it('AC-4: retains a stronger policy and its policy id', async () => {
      const policy = { id: 'p-1' } as ApprovalPolicyRecord;
      resolve.mockResolvedValue({ mode: 'human', floor: 'none', policy, source: 'policy' });
      await agent(() => gate.gate('label.delete', input, { ...opts, minMode: 'agent' }, now));
      expect(requests.create).toHaveBeenCalledWith(expect.objectContaining({ requiredMode: 'human', policyId: 'p-1' }));
    });

    it('AC-5: a user executes under the minimum approval requirement', async () => {
      resolve.mockResolvedValue({ mode: 'none', floor: 'none', policy: null, source: 'default' });
      const outcome = await asActor({ type: 'USER', id: 'u1' }, () => gate.gate('label.delete', input, { ...opts, minMode: 'agent' }, now));
      expect(outcome).toMatchObject({ status: 'executed', approval: {
        requiredMode: 'agent', satisfiedBy: 'human', approverType: 'USER', approverId: 'u1',
      } });
      expect(testCommand.state.calls).toEqual([input]);
    });

    it('AC-6/7: applies the minimum after reducing all keys without lowering a stricter extra key', async () => {
      resolve.mockImplementation(async ({ key }: { key: string }) => ({
        mode: key === 'extra' ? 'self' : 'none', floor: 'none', policy: null, source: 'default',
      }));
      await agent(() => gate.gate('label.delete', input, { ...opts, alsoKeys: ['extra'], minMode: 'agent' }, now));
      expect(requests.create).toHaveBeenCalledWith(expect.objectContaining({ requiredMode: 'agent' }));
      resolve.mockImplementation(async ({ key }: { key: string }) => ({
        mode: key === 'extra' ? 'human' : 'none', floor: 'none', policy: null, source: 'default',
      }));
      await agent(() => gate.gate('label.delete', input, { ...opts, alsoKeys: ['extra'], minMode: 'agent' }, now));
      expect(requests.create).toHaveBeenLastCalledWith(expect.objectContaining({ requiredMode: 'human' }));
    });

    it('AC-8: never raises a not-approvable resolution', async () => {
      resolve.mockResolvedValue({ mode: 'none', floor: 'none', policy: null, source: 'not-approvable' });
      await expect(gateMin('none', 'not-approvable')).resolves.toMatchObject({ status: 'executed' });
      expect(requests.create).not.toHaveBeenCalled();
    });

    it('AC-11: retains the unsupported actor refusal with a minimum', async () => {
      await expect(asActor({ type: 'RUNNER', id: 'r1' }, () => gate.gate('label.delete', input, { ...opts, minMode: 'agent' }, now)))
        .rejects.toThrow('approval gate cannot gate actor RUNNER/r1');
      untouched();
    });
  });

  describe('whole-branch fix B1 — a weaker pending duplicate is superseded', () => {
    const selfPolicy: ApprovalPolicyRecord = {
      id: 'p-self', selector: 'p1|label.delete|type:AGENT', projectId: 'p1', permissionPattern: 'label.delete',
      principalType: 'AGENT', roleId: null, principalId: null, mode: 'self', timeoutSec: 600,
      onTimeout: 'approve', requiredApprovals: 1, approverMustHoldAction: false, requireDistinctApprover: false,
      updatedByType: 'USER', updatedById: 'u1', createdAt: now, updatedAt: now,
    };

    it('B1: supersedes the self-mode duplicate a contextual minimum has outgrown', async () => {
      // The ask an agent opened while the floor did not apply, then re-sent after it fixed the ticket
      // itself: the same body, the same policy, but now under `minMode: 'agent'`.
      resolve.mockResolvedValue({ mode: 'self', floor: 'none', policy: selfPolicy, source: 'policy' });
      const stale = storedRequest({ id: 'request-self', requiredMode: 'self', policyId: 'p-self', onTimeout: 'approve' });
      requests.findPendingDuplicate.mockResolvedValue(stale);
      requests.transition.mockResolvedValue({ ...stale, status: 'cancelled' });

      const outcome = await agent(() => gate.gate('label.delete', input, { ...opts, minMode: 'agent' }, now));

      expect(outcome).toMatchObject({
        status: 'pending',
        request: { requiredMode: 'agent', policyId: null, onTimeout: 'reject', status: 'pending' },
      });
      expect((outcome as { request: ApprovalRequestRecord }).request.id).not.toBe('request-self');
      expect(requests.transition).toHaveBeenCalledExactlyOnceWith('request-self', 'pending', { status: 'cancelled', settledAt: now });
      // The cancellation is recorded with the ask it replaces, in the same transaction.
      expect(transactions.run).toHaveBeenCalledTimes(1);
      expect(events.record).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: 'request-self', status: 'cancelled' }));
      expect(events.record).toHaveBeenNthCalledWith(2, expect.objectContaining({ status: 'pending', requiredMode: 'agent' }));
      expect(requests.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        requiredMode: 'agent', policyId: null, onTimeout: 'reject',
      }));
      expect(testCommand.state.calls).toEqual([]);
    });

    it('B1: supersedes a policy duplicate when the minimum resolved without a policy', async () => {
      // Equal modes, different timeout rules: the minimum's no-policy defaults must not be exchanged
      // for a duplicate whose policy could release the ask on timeout.
      resolve.mockResolvedValue({ mode: 'self', floor: 'none', policy: selfPolicy, source: 'policy' });
      const stale = storedRequest({ id: 'request-policy', requiredMode: 'agent', policyId: 'p-self', onTimeout: 'approve' });
      requests.findPendingDuplicate.mockResolvedValue(stale);
      requests.transition.mockResolvedValue({ ...stale, status: 'cancelled' });

      const outcome = await agent(() => gate.gate('label.delete', input, { ...opts, minMode: 'agent' }, now));

      expect(requests.transition).toHaveBeenCalledExactlyOnceWith('request-policy', 'pending', { status: 'cancelled', settledAt: now });
      expect(outcome).toMatchObject({ status: 'pending', request: { policyId: null, onTimeout: 'reject' } });
    });

    it('B1: reuses a duplicate that is stricter than the resolution this call reached', async () => {
      resolve.mockResolvedValue({ mode: 'agent', floor: 'none', policy: null, source: 'default' });
      const stricter = storedRequest({ id: 'request-human', requiredMode: 'human', policyId: null });
      requests.findPendingDuplicate.mockResolvedValue(stricter);

      await expect(agent(() => gate.gate('label.delete', input, { ...opts, minMode: 'agent' }, now)))
        .resolves.toEqual({ status: 'pending', request: stricter });
      expect(requests.transition).not.toHaveBeenCalled();
      expect(requests.create).not.toHaveBeenCalled();
    });

    it('B1: reuses an equal duplicate under a policy without a minimum', async () => {
      resolve.mockResolvedValue({ mode: 'self', floor: 'none', policy: selfPolicy, source: 'policy' });
      const pending = storedRequest({ id: 'request-self', requiredMode: 'self', policyId: 'p-self', onTimeout: 'approve' });
      requests.findPendingDuplicate.mockResolvedValue(pending);

      await expect(agent(() => gate.gate('label.delete', input, opts, now)))
        .resolves.toEqual({ status: 'pending', request: pending });
      expect(requests.transition).not.toHaveBeenCalled();
      expect(requests.create).not.toHaveBeenCalled();
    });

    it('B1: opens the replacement even when the supersede loses its race', async () => {
      resolve.mockResolvedValue({ mode: 'self', floor: 'none', policy: selfPolicy, source: 'policy' });
      const stale = storedRequest({ id: 'request-self', requiredMode: 'self', policyId: 'p-self' });
      requests.findPendingDuplicate.mockResolvedValue(stale);
      // Another call cancelled it between the lookup and this transaction.
      requests.transition.mockResolvedValue(null);

      const outcome = await agent(() => gate.gate('label.delete', input, { ...opts, minMode: 'agent' }, now));

      expect(outcome).toMatchObject({ status: 'pending', request: { requiredMode: 'agent' } });
      expect(events.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'pending' }));
    });
  });

  describe('US-006 — strictest resolution across extra keys', () => {
    const primaryKey = 'ticket.transition.start';
    const extraKey = 'ticket.update';
    const alsoOpts = { projectId: 'p1', variant: 'rest:tickets.update-status', alsoKeys: [extraKey] };
    const registerPrimary = () => {
      const primary = configurableTestCommand(primaryKey, { variant: alsoOpts.variant });
      registry.register(primary.command);
      return primary;
    };

    it('AC-1..3: uses the strictest extra-key mode but keeps the primary command and request key', async () => {
      registerPrimary();
      resolve.mockImplementation(async ({ key }: { key: string }) => ({
        mode: key === primaryKey ? 'none' : 'agent', floor: 'none', policy: null, source: 'default',
      }));

      const outcome = await agent(() => gate.gate(primaryKey, input, alsoOpts, now));

      expect(outcome).toMatchObject({ status: 'pending', request: { permissionKey: primaryKey, requiredMode: 'agent' } });
      expect(resolve.mock.calls.map(([resolution]) => resolution)).toEqual([
        { key: primaryKey, projectId: 'p1', subject: { type: 'AGENT', id: 'a1' } },
        { key: extraKey, projectId: 'p1', subject: { type: 'AGENT', id: 'a1' } },
      ]);
      expect(requests.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ permissionKey: primaryKey, requiredMode: 'agent' }));
    });

    it('AC-4: keeps the primary resolution when it is stricter', async () => {
      registerPrimary();
      resolve.mockImplementation(async ({ key }: { key: string }) => ({
        mode: key === primaryKey ? 'human' : 'agent', floor: 'none', policy: null, source: 'default',
      }));

      await agent(() => gate.gate(primaryKey, input, alsoOpts, now));
      expect(requests.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requiredMode: 'human' }));
    });

    it('AC-5..6: runs immediately when all keys resolve to none', async () => {
      registerPrimary();
      resolve.mockResolvedValue({ mode: 'none', floor: 'none', policy: null, source: 'default' });

      await expect(agent(() => gate.gate(primaryKey, input, alsoOpts, now))).resolves.toMatchObject({ status: 'executed' });
      expect(requests.create).not.toHaveBeenCalled();
    });

    it('AC-7: keeps the primary policy on a mode tie', async () => {
      registerPrimary();
      const primaryPolicy = { id: 'pol-start' } as ApprovalPolicyRecord;
      const extraPolicy = { id: 'pol-update' } as ApprovalPolicyRecord;
      resolve.mockImplementation(async ({ key }: { key: string }) => ({
        mode: 'agent', floor: 'none', policy: key === primaryKey ? primaryPolicy : extraPolicy, source: 'policy',
      }));

      await agent(() => gate.gate(primaryKey, input, alsoOpts, now));
      expect(requests.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ policyId: 'pol-start' }));
    });

    it.each([['AC-8', undefined], ['AC-9', []] as const])('%s: resolves only the primary when alsoKeys is absent or empty', async (_ac, alsoKeys) => {
      await agent(() => gate.gate('label.delete', input, { projectId: 'p1', ...(alsoKeys === undefined ? {} : { alsoKeys }) }));
      expect(resolve).toHaveBeenCalledExactlyOnceWith({ key: 'label.delete', projectId: 'p1', subject: { type: 'AGENT', id: 'a1' } });
    });

    it('AC-11..13: propagates extra-key resolver failure before execution or request creation', async () => {
      const primary = registerPrimary();
      const failure = Object.assign(new Error('policy failure'), { name: 'PolicyResolutionError' });
      resolve.mockImplementation(async ({ key }: { key: string }) => {
        if (key === extraKey) throw failure;
        return { mode: 'none', floor: 'none', policy: null, source: 'default' };
      });

      await expect(agent(() => gate.gate(primaryKey, input, alsoOpts, now))).rejects.toBe(failure);
      expect(primary.state.calls).toEqual([]);
      expect(requests.create).not.toHaveBeenCalled();
      expect(requests.findPendingDuplicate).not.toHaveBeenCalled();
    });
  });

  it('opens a variant request with the variant on the record and the duplicate match', async () => {
    const variant = configurableTestCommand('label.delete', { variant: 'rest:labels.delete' });
    registry.register(variant.command);
    resolve.mockResolvedValue({ mode: 'agent', floor: 'none', policy: null, source: 'default' });

    const outcome = await agent(() => gate.gate('label.delete', input, { ...opts, variant: 'rest:labels.delete' }, now));

    expect(outcome).toMatchObject({ status: 'pending', request: { permissionKey: 'label.delete', variant: 'rest:labels.delete' } });
    expect(requests.findPendingDuplicate).toHaveBeenCalledExactlyOnceWith({
      actorType: 'AGENT', actorId: 'a1', onBehalfOfType: null, onBehalfOfId: null,
      permissionKey: 'label.delete', projectId: 'p1', inputHash: approvalInputHash(input), variant: 'rest:labels.delete',
    }, now);
    expect(testCommand.state.calls).toEqual([]);
    expect(variant.state.calls).toEqual([]);
  });

  /**
   * `gate-secret` US-001: a redeem command's request stores the redacted input and the redeem flag,
   * so no secret reaches the row and the approval only releases the request.
   */
  describe('redeem commands', () => {
    const variant = 'rest:test.redeem';
    const agentMode: ResolvedApproval = { mode: 'agent', floor: 'none', policy: null, source: 'default' };
    const noneMode: ResolvedApproval = { mode: 'none', floor: 'none', policy: null, source: 'not-approvable' };
    /** The `agent.create` command this case redeems; a fresh registry per case takes one per pair. */
    const redeeming = (patch: Partial<TestRedeemState> = {}) => {
      const helper = configurableTestCommand('agent.create', { variant });
      helper.state.redeem = { calls: [], drop: ['secret'], answer: null, withoutRedact: false, onlyWhenRedacted: false, ...patch };
      registry.register(helper.command);

      return helper;
    };
    const gateAgentCreate = (value: Record<string, string>) =>
      agent(() => gate.gate('agent.create', value, { projectId: null, variant }, now));

    it('AC-1: stores the redacted input, its hash and the redeem flag', async () => {
      const command = redeeming();
      resolve.mockResolvedValue(agentMode);

      await gateAgentCreate({ name: 'a', secret: 's' });

      expect(command.state.redeem?.calls).toEqual([{ name: 'a', secret: 's' }]);
      expect(requests.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        permissionKey: 'agent.create',
        variant,
        input: { name: 'a' },
        inputHash: approvalInputHash({ name: 'a' }),
        redeem: true,
      }));
    });

    it('AC-2: two calls whose secrets differ deduplicate on the redacted hash', async () => {
      redeeming();
      resolve.mockResolvedValue(agentMode);

      await gateAgentCreate({ name: 'a', secret: 's1' });
      await gateAgentCreate({ name: 'a', secret: 's2' });

      expect(requests.findPendingDuplicate.mock.calls.map(([match]) => match.inputHash))
        .toEqual([approvalInputHash({ name: 'a' }), approvalInputHash({ name: 'a' })]);
    });

    it('AC-3: a command without redeem stores the whole input and no redeem flag', async () => {
      registry.register(configurableTestCommand('agent.create', { variant }).command);
      resolve.mockResolvedValue(agentMode);

      await gateAgentCreate({ name: 'a', secret: 's' });

      const created = requests.create.mock.calls[0]?.[0];
      expect(created?.input).toEqual({ name: 'a', secret: 's' });
      expect(created?.inputHash).toBe(approvalInputHash({ name: 'a', secret: 's' }));
      expect('redeem' in (created ?? {})).toBe(false);
    });

    it('AC-4: redeem declared without a redact stores the whole input and still marks the request', async () => {
      redeeming({ withoutRedact: true, onlyWhenRedacted: false });
      resolve.mockResolvedValue(agentMode);

      await gateAgentCreate({ name: 'a', secret: 's' });

      expect(requests.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        input: { name: 'a', secret: 's' },
        inputHash: approvalInputHash({ name: 'a', secret: 's' }),
        redeem: true,
      }));
    });

    it('AC-5: under mode none a redeem command executes with the full input and opens no request', async () => {
      const command = redeeming();
      resolve.mockResolvedValue(noneMode);

      await expect(gateAgentCreate({ name: 'a', secret: 's' }))
        .resolves.toEqual({ status: 'executed', result: 'done', approval: { requiredMode: 'none', satisfiedBy: 'none' } });
      expect(command.state.calls).toEqual([{ name: 'a', secret: 's' }]);
      expect(command.state.redeem?.calls).toEqual([]);
      expect(requests.findPendingDuplicate).not.toHaveBeenCalled();
      expect(requests.create).not.toHaveBeenCalled();
    });

    it('AC-9: a redact that answers undefined refuses and never stores the input', async () => {
      const command = redeeming({ answer: { value: undefined } });
      resolve.mockResolvedValue(agentMode);

      await expect(gateAgentCreate({ name: 'a', secret: 's' }))
        .rejects.toThrow('approval redeem redact returned no input: agent.create');
      expect(requests.create).not.toHaveBeenCalled();
      expect(command.state.calls).toEqual([]);
    });

    it('AC-10: a repeat that differs only in a redacted field answers the first request', async () => {
      redeeming();
      resolve.mockResolvedValue(agentMode);
      // The store answers the pending request when the frozen hash matches, as the repository does.
      const opened: ApprovalRequestRecord[] = [];
      requests.create.mockImplementation(async (record) => {
        opened.push(record);

        return record;
      });
      requests.findPendingDuplicate.mockImplementation(async (match) =>
        opened.find((record) => record.inputHash === match.inputHash && record.status === 'pending' && record.expiresAt > now) ?? null);

      const first = await gateAgentCreate({ name: 'a', secret: 's1' });
      const second = await gateAgentCreate({ name: 'a', secret: 's2' });

      expect(first).toMatchObject({ status: 'pending', request: { status: 'pending', redeem: true, input: { name: 'a' } } });
      expect(second).toEqual(first);
      expect(requests.create).toHaveBeenCalledTimes(1);
      expect(requests.findPendingDuplicate).toHaveBeenCalledTimes(2);
    });

    it('AC-11: a redact that answers null refuses before storing or executing', async () => {
      const command = redeeming({ answer: { value: null } });
      resolve.mockResolvedValue(agentMode);

      await expect(gateAgentCreate({ name: 'a', secret: 's' }))
        .rejects.toEqual(new Error('approval redeem redact returned no input: agent.create'));
      expect(requests.findPendingDuplicate).not.toHaveBeenCalled();
      expect(requests.create).not.toHaveBeenCalled();
      expect(command.state.calls).toEqual([]);
    });

    /**
     * US-004: a command whose body only sometimes carries a secret (the fleet repo create: a GitHub
     * body names a repo, a GitLab body adds two tokens) redeems only when the redaction removed
     * something. A body without a secret keeps the ordinary flow, so its request runs when it is
     * approved.
     */
    it('US-004: a command that redeems only when redacted keeps the ordinary flow for a body without a secret', async () => {
      redeeming({ onlyWhenRedacted: true, drop: ['secret'] });
      resolve.mockResolvedValue(agentMode);

      await gateAgentCreate({ name: 'a' });

      const created = requests.create.mock.calls[0]?.[0];
      expect(created?.input).toEqual({ name: 'a' });
      expect(created?.inputHash).toBe(approvalInputHash({ name: 'a' }));
      expect('redeem' in (created ?? {})).toBe(false);
    });

    it('US-004: the same command redeems a body that carried a secret', async () => {
      redeeming({ onlyWhenRedacted: true, drop: ['secret'] });
      resolve.mockResolvedValue(agentMode);

      await gateAgentCreate({ name: 'a', secret: 's' });

      expect(requests.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        input: { name: 'a' },
        inputHash: approvalInputHash({ name: 'a' }),
        redeem: true,
      }));
    });
  });

  /**
   * SPEC approval-previews US-001: the opening-time ticket capture is part of opening the request — the
   * same transaction, immediately after the insert — so a capture that fails never leaves an ask whose
   * comparison silently has no originals. What is capturable is the repository's decision (the pure rules
   * in `approval-ticket-snapshot.ts`); the gate only asks, once, for the request it created.
   */
  describe('US-001 — opening-time ticket capture', () => {
    const openPending = () => {
      resolve.mockResolvedValue({ mode: 'agent', floor: 'none', policy: null, source: 'default' });
      return agent(() => gate.gate('label.delete', input, opts, now));
    };

    it('AC-1: captures the request it created, inside the opening transaction', async () => {
      requests.captureTicketBefore.mockImplementation(async () => {
        expect(currentBookkeepingReason()).toBe('approval.request-open');
      });

      const outcome = await openPending();

      const created = requests.create.mock.calls[0]?.[0];
      expect(outcome).toMatchObject({ status: 'pending', request: { id: created?.id } });
      expect(requests.captureTicketBefore).toHaveBeenCalledExactlyOnceWith(created);
      expect(transactions.run).toHaveBeenCalledTimes(1);
      expect(events.record).toHaveBeenCalledTimes(1);
    });

    it('AC-2: a retried call that answers the still-pending request captures nothing', async () => {
      resolve.mockResolvedValue({ mode: 'agent', floor: 'none', policy: null, source: 'default' });
      const existing = storedRequest();
      requests.findPendingDuplicate.mockResolvedValue(existing);

      await expect(agent(() => gate.gate('label.delete', input, opts, now)))
        .resolves.toEqual({ status: 'pending', request: existing });
      expect(requests.captureTicketBefore).not.toHaveBeenCalled();
    });

    it('AC-10: a failing capture aborts the opening and records no event', async () => {
      const failure = new Error('snapshot write failed');
      requests.captureTicketBefore.mockRejectedValue(failure);

      await expect(openPending()).rejects.toBe(failure);

      expect(requests.create).toHaveBeenCalledTimes(1);
      expect(events.record).not.toHaveBeenCalled();
    });

    it('asks for no capture when no policy opens a request', async () => {
      await expect(agent(() => gate.gate('label.delete', input, opts, now))).resolves.toMatchObject({ status: 'executed' });
      expect(requests.captureTicketBefore).not.toHaveBeenCalled();
    });
  });
});

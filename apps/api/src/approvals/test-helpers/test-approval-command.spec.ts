import { ApprovalCommandRegistry, type ApprovalCommand } from '../approval-command.registry';
import {
  configurableTestCommand,
  installOverRegisteredCommand,
  type TestCommandInput,
} from './test-approval-command';

/**
 * P3 approval core (US-007). The reusable command a spec registers under an approvable key, so the
 * gate, decision and execution cases can make it parse, fail, write, audit and run on demand.
 */
describe('configurableTestCommand', () => {
  it('AC-9: parseThrowsAfter 1 lets the first parse through, fails the second, and reset() clears it', () => {
    const { command, state, reset } = configurableTestCommand('label.delete');
    state.parseThrowsAfter = 1;

    expect(command.parse({ labelId: 'l1' })).toEqual({ labelId: 'l1' });
    expect(() => command.parse({ labelId: 'l1' })).toThrow(TypeError);
    expect(() => command.parse({ labelId: 'l1' })).toThrow('test parse refused');

    reset();

    expect(command.parse({ labelId: 'l1' })).toEqual({ labelId: 'l1' });
    expect(state.calls).toEqual([]);
  });

  it('parses an object of string values into a copy, and refuses anything else', async () => {
    const { command } = configurableTestCommand('label.delete');
    const input = { labelId: 'l1' };

    const parsed = command.parse(input);
    expect(parsed).toEqual({ labelId: 'l1' });
    expect(parsed).not.toBe(input);
    expect(await command.execute(parsed)).toBe('done');
    expect(() => command.parse({ labelId: 1 })).toThrow(TypeError);
    expect(() => command.parse(['l1'])).toThrow(TypeError);
    expect(() => command.parse(null)).toThrow(TypeError);
  });

  it('records every executed input on state.calls and returns done', async () => {
    const { command, state } = configurableTestCommand('label.delete');

    expect(await command.execute({ labelId: 'l1' })).toBe('done');
    expect(await command.execute({ labelId: 'l2' })).toBe('done');

    expect(state.calls).toEqual([{ labelId: 'l1' }, { labelId: 'l2' }]);
  });

  it('records the decision each execute received, aligned with the recorded calls', async () => {
    const { command, state } = configurableTestCommand('label.delete');

    await command.execute({ labelId: 'l1' });
    await command.execute({ labelId: 'l2' }, { remember: true });

    expect(state.decisions).toEqual([undefined, { remember: true }]);
    expect(state.calls).toHaveLength(state.decisions.length);
  });

  it('honours parseThrows and parseReturnsUndefined', () => {
    const { command, state } = configurableTestCommand('label.delete');

    state.parseReturnsUndefined = true;
    expect(command.parse({ labelId: 'l1' })).toBeUndefined();

    state.parseReturnsUndefined = false;
    state.parseThrows = true;
    expect(() => command.parse({ labelId: 'l1' })).toThrow(TypeError);
  });

  it('throws after its other effects when executeThrows is set', async () => {
    const { command, state } = configurableTestCommand('label.delete');
    state.executeThrows = true;

    await expect(command.execute({ labelId: 'l1' })).rejects.toThrow('boom');
    expect(state.calls).toEqual([{ labelId: 'l1' }]);
    expect(await command.execute({ labelId: 'l2' }).catch((error: Error) => error.message)).toBe('boom');
  });

  it('writes the configured Label row through Prisma before the rest', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'label-1' });
    const { command, state } = configurableTestCommand('label.delete', { prisma: { client: { label: { create } } } });
    state.writeLabel = { projectId: 'p1', name: 'bug' };

    await command.execute({ labelId: 'l1' });

    expect(create).toHaveBeenCalledExactlyOnceWith({ data: { projectId: 'p1', name: 'bug' } });
  });

  it('records the audit entry with its own key when recordAudit is set', async () => {
    const record = vi.fn().mockResolvedValue(undefined);
    const { command, state } = configurableTestCommand('label.delete', { audit: { record } });
    state.recordAudit = true;

    await command.execute({ labelId: 'l1' });

    expect(record).toHaveBeenCalledExactlyOnceWith({ key: 'label.delete', resourceType: 'test', resourceId: 'test' });
  });

  it('uses toResult when set and leaves it undefined otherwise', () => {
    const { command, state } = configurableTestCommand('label.delete');
    expect(command.toResult).toBeUndefined();

    state.toResult = (result: string) => ({ deleted: result === 'done' ? 1 : 0 });
    expect(command.toResult?.('done')).toEqual({ deleted: 1 });
  });

  it('carries parseDecision only while a case asks for one, recording each call and its answer', () => {
    const { command, state } = configurableTestCommand('label.delete');
    expect(command.parseDecision).toBeUndefined();

    state.parseDecision = { calls: [], result: { remember: true }, throws: false };
    expect(command.parseDecision?.('approve', { remember: true }, { labelId: 'l1' })).toEqual({ remember: true });
    expect(state.parseDecision.calls).toEqual([{ decision: 'approve', params: { remember: true }, input: { labelId: 'l1' } }]);

    state.parseDecision.throws = true;
    expect(() => command.parseDecision?.('reject', undefined, { labelId: 'l1' })).toThrow('test parse refused');

    state.parseDecision = null;
    expect(command.parseDecision).toBeUndefined();
  });

  it('carries onReject only while a case asks for one, recording each call and throwing when set', async () => {
    const { command, state } = configurableTestCommand('label.delete');
    expect(command.onReject).toBeUndefined();

    state.onReject = { calls: [], throws: null };
    await command.onReject?.({ labelId: 'l1' }, { choice: 'deny' });
    expect(state.onReject.calls).toEqual([{ input: { labelId: 'l1' }, decision: { choice: 'deny' } }]);

    const failure = new Error('reject refused');
    state.onReject.throws = failure;
    await expect(command.onReject?.({ labelId: 'l1' }, undefined)).rejects.toBe(failure);
    expect(state.onReject.calls).toHaveLength(2);

    state.onReject = null;
    expect(command.onReject).toBeUndefined();
  });

  it('carries afterCommit only while a case asks for one, recording each call and throwing when set', async () => {
    const { command, state } = configurableTestCommand('label.delete');
    expect(command.afterCommit).toBeUndefined();

    state.afterCommit = { calls: [], throws: null };
    await command.afterCommit?.({ labelId: 'l1' }, { remember: true }, 'done');
    expect(state.afterCommit.calls).toEqual([{ input: { labelId: 'l1' }, decision: { remember: true }, result: 'done' }]);

    const failure = new Error('after-commit refused');
    state.afterCommit.throws = failure;
    await expect(command.afterCommit?.({ labelId: 'l1' }, undefined, 'done')).rejects.toBe(failure);
    expect(state.afterCommit.calls).toHaveLength(2);

    state.afterCommit = null;
    expect(command.afterCommit).toBeUndefined();
  });

  it('carries the redeem contract only while the switch is on', () => {
    const { command, state } = configurableTestCommand('agent.create');

    expect(command.redeem).toBeUndefined();
    state.redeem = { calls: [], drop: ['secret'], answer: null, withoutRedact: false, onlyWhenRedacted: false };
    expect(command.redeem?.redact?.({ name: 'a', secret: 's' })).toEqual({ name: 'a' });
    expect(state.redeem.calls).toEqual([{ name: 'a', secret: 's' }]);
    state.redeem = { calls: [], drop: [], answer: { value: null }, withoutRedact: false, onlyWhenRedacted: false };
    expect(command.redeem?.redact?.({ name: 'a' })).toBeNull();
    state.redeem = { calls: [], drop: ['secret'], answer: null, withoutRedact: true, onlyWhenRedacted: false };
    expect(command.redeem).toEqual({});
  });

  it('turns every state field off on reset()', () => {
    const { state, reset } = configurableTestCommand('label.delete');
    Object.assign(state, {
      parseThrows: true,
      parseThrowsAfter: 2,
      parseReturnsUndefined: true,
      executeThrows: true,
      executeError: null,
      writeLabel: { projectId: 'p1', name: 'bug' },
      recordAudit: true,
      toResult: () => null,
      parseDecision: { calls: [], result: 'ok', throws: false },
      onReject: { calls: [], throws: null },
      afterCommit: { calls: [], throws: null },
      redeem: { calls: [], drop: ['secret'], answer: null, withoutRedact: false, onlyWhenRedacted: false },
    });

    reset();

    expect(state).toEqual({
      calls: [],
      decisions: [],
      parseThrows: false,
      parseThrowsAfter: null,
      parseReturnsUndefined: false,
      executeThrows: false,
      executeError: null,
      writeLabel: null,
      recordAudit: false,
      toResult: null,
      parseDecision: null,
      onReject: null,
      afterCommit: null,
      redeem: null,
    });
  });

  it('names the missing dependency instead of failing obscurely', async () => {
    const { command, state } = configurableTestCommand('label.delete');
    state.writeLabel = { projectId: 'p1', name: 'bug' };

    await expect(command.execute({ labelId: 'l1' })).rejects.toThrow('needs a prisma dependency');
  });
});

/**
 * P3d-2 CI repair. A spec that boots `AppModule` cannot register a double for a key production
 * already registered (the two fleet asks), so it installs the double over the production command.
 */
describe('installOverRegisteredCommand', () => {
  /** The command a module's `onModuleInit` registered before the spec took the key over. */
  const registeredStub = (): ApprovalCommand<TestCommandInput, string> => ({
    key: 'label.delete',
    parse: (input) => input as TestCommandInput,
    execute: async () => 'production',
  });

  const withRegistered = () => {
    const registry = new ApprovalCommandRegistry();
    const registered = registeredStub();
    registry.register(registered);

    return { registry, registered };
  };

  it('replaces the registered command’s behaviour and leaves the registry holding that instance', async () => {
    const { registry, registered } = withRegistered();
    const double = configurableTestCommand('label.delete');

    installOverRegisteredCommand(registry, double.command);

    expect(registry.get('label.delete')).toBe(registered);
    expect(registered.parse({ labelId: 'l1' })).toEqual({ labelId: 'l1' });
    await expect(registered.execute({ labelId: 'l1' })).resolves.toBe('done');
    expect(double.state.calls).toEqual([{ labelId: 'l1' }]);
    expect(registry.get('label.delete')?.key).toBe('label.delete');
  });

  it('installs the hooks as live switches, so a case can still turn them on after the install', () => {
    const { registry, registered } = withRegistered();
    const double = configurableTestCommand('label.delete');
    installOverRegisteredCommand(registry, double.command);
    expect(registered.toResult).toBeUndefined();
    expect(registered.parseDecision).toBeUndefined();

    double.state.toResult = (result: string) => ({ ran: result });
    double.state.parseDecision = { calls: [], result: 'ok', throws: false };

    expect(registered.toResult?.('done')).toEqual({ ran: 'done' });
    expect(registered.parseDecision?.('approve', undefined, { labelId: 'l1' })).toBe('ok');

    double.state.toResult = null;
    double.state.parseDecision = null;

    expect(registered.toResult).toBeUndefined();
    expect(registered.parseDecision).toBeUndefined();
  });

  it('refuses a key nothing is registered for, naming it', () => {
    const registry = new ApprovalCommandRegistry();

    expect(() => installOverRegisteredCommand(registry, configurableTestCommand('label.delete').command))
      .toThrow('installOverRegisteredCommand: no command registered for label.delete');
  });
});

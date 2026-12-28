import { ValidationAppException } from '@nathapp/nestjs-common';
import { isModelAliasTarget } from '../common/agent-jobs';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { GIT_REF_RE, normalizeDispatch, type DispatchInput } from './dispatch-input';
import { DispatchFleetJobDto } from './dto/dispatch-fleet-job.dto';

const dto = (over: Partial<DispatchFleetJobDto> = {}): DispatchFleetJobDto =>
  Object.assign({ repoId: 'repo-1', command: 'RUN', feature: 'auth-flow', maxCostUsd: 5 }, over) as DispatchFleetJobDto;

describe('normalizeDispatch (spec §5.1)', () => {
  it('fills defaults', () => {
    expect(normalizeDispatch(dto(), 'trunk')).toEqual({
      repoId: 'repo-1', ref: 'trunk', command: 'RUN', feature: 'auth-flow', planFrom: null, profiles: [],
      maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600, selectorLabels: [], pinnedRunnerId: null, agentInput: null,
    });
  });

  it('throws ValidationAppException with the dispatch-input key for missing REVIEW prNumber', () => {
    try {
      normalizeDispatch(dto({ command: 'REVIEW', feature: undefined }), 'main');
      throw new Error('expected normalizeDispatch to reject a missing prNumber');
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationAppException);
      expect(error).toMatchObject({ prefix: 'fleet.dispatchInput', args: { reason: 'prNumber required for REVIEW' } });
    }
  });

  it('normalizes REVIEW inputs from the PR number and default branch', () => {
    expect(normalizeDispatch(dto({ command: 'REVIEW', feature: undefined, prNumber: 42 } as Partial<DispatchFleetJobDto>), 'main'))
      .toEqual(expect.objectContaining({ command: 'REVIEW', feature: 'review-pr-42', ref: 'main', planFrom: null, bashMode: 'raw' }));
  });

  it('normalizes FIX inputs from the PR number and default branch', () => {
    expect(normalizeDispatch(dto({ command: 'FIX', feature: undefined, prNumber: 7 } as Partial<DispatchFleetJobDto>), 'main'))
      .toEqual(expect.objectContaining({ command: 'FIX', feature: 'review-pr-7', ref: 'main', planFrom: null, bashMode: 'raw' }));
  });

  it.each([
    ['missing PR number', { command: 'REVIEW', feature: undefined }, 'prNumber required for REVIEW'],
    ['null PR number', { command: 'REVIEW', feature: undefined, prNumber: null }, 'prNumber required for REVIEW'],
    ['provided feature', { command: 'REVIEW', feature: 'something', prNumber: 42 }, 'feature is derived for REVIEW'],
    ['planFrom', { command: 'REVIEW', feature: undefined, prNumber: 42, planFrom: 'docs/a.md' }, 'planFrom is only for PLAN'],
    ['ref', { command: 'REVIEW', feature: undefined, prNumber: 42, ref: 'other' }, 'ref is the default branch for REVIEW'],
    ['bash mode', { command: 'REVIEW', feature: undefined, prNumber: 42, bashMode: 'escalate' }, 'bashMode must be raw for REVIEW'],
    ['ticket refs', { command: 'REVIEW', feature: undefined, prNumber: 42, ticketRefs: ['KD-1'] }, 'ticketRefs is not for REVIEW'],
    ['missing RUN feature', { command: 'RUN', feature: undefined }, 'feature'],
    ['reserved feature', { command: 'RUN', feature: 'review-pr-5' }, 'feature is reserved for REVIEW and FIX'],
    ['PR number on RUN', { command: 'RUN', prNumber: 3 }, 'prNumber is only for REVIEW and FIX'],
    ['missing FIX PR number', { command: 'FIX', feature: undefined }, 'prNumber required for FIX'],
    ['FIX feature', { command: 'FIX', feature: 'custom', prNumber: 7 }, 'feature is derived for FIX'],
    ['FIX ref', { command: 'FIX', feature: undefined, prNumber: 7, ref: 'other' }, 'ref is the default branch for FIX'],
    ['FIX bash mode', { command: 'FIX', feature: undefined, prNumber: 7, bashMode: 'gated' }, 'bashMode must be raw for FIX'],
    ['FIX ticket refs', { command: 'FIX', feature: undefined, prNumber: 7, ticketRefs: ['KD-1'] }, 'ticketRefs is not for FIX'],
    ['FIX planFrom', { command: 'FIX', feature: undefined, prNumber: 7, planFrom: 'docs/a.md' }, 'planFrom is only for PLAN'],
    ['FIX with RUN feature', { command: 'RUN', feature: 'review-pr-3' }, 'feature is reserved for REVIEW and FIX'],
    ['PR number on PLAN', { command: 'PLAN', prNumber: 3 }, 'prNumber is only for REVIEW and FIX'],
  ])('rejects %s', (_label, input, reason) => {
    expect(() => normalizeDispatch(dto(input as Partial<DispatchFleetJobDto>), 'main'))
      .toThrow(expect.objectContaining({ args: { reason } }));
  });

  it('keeps profile order and sorts/dedups labels', () => {
    const out = normalizeDispatch(dto({ profiles: ['b', 'a'], selectorLabels: ['linux', 'gpu', 'linux'] }), 'main');
    expect(out.profiles).toEqual(['b', 'a']);
    expect(out.selectorLabels).toEqual(['gpu', 'linux']);
  });

  it.each([
    ['PLAN without planFrom', dto({ command: 'PLAN' })],
    ['RUN with planFrom', dto({ planFrom: 'docs/spec.md' })],
    ['absolute planFrom', dto({ command: 'PLAN', planFrom: '/etc/passwd' })],
    ['planFrom escaping the repo', dto({ command: 'PLAN', planFrom: 'docs/../../x.md' })],
    ['planFrom with a backslash', dto({ command: 'PLAN', planFrom: 'docs\\spec.md' })],
    ['planFrom starting with a dash', dto({ command: 'PLAN', planFrom: '-rf.md' })],
    ['a reserved per-job profile', dto({ profiles: ['koda-job-abc'] })],
    ['a duplicate profile', dto({ profiles: ['fast', 'fast'] })],
    ['a feature with ..', dto({ feature: 'a..b' })],
  ])('rejects %s', (_label, input) => {
    expect(() => normalizeDispatch(input, 'main')).toThrow(ValidationAppException);
  });

  it.each([['main', true], ['feature/x', true], ['v1.2.3', true], ['-x', false], ['.foo', false], ['.hidden/x', false], ['a..b', false], ['a//b', false], ['x.lock', false], ['x/', false], ['a b', false]])(
    'ref %s valid=%s', (ref, ok) => {
      expect(GIT_REF_RE.test(ref)).toBe(ok);
    },
  );
});

describe('AGENT dispatch input', () => {
  const agent = { name: 'spec-reviewer', task: 'Review the spec' };
  it('normalizes default ref and stores only supplied agent keys', () => {
    expect(normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent }), 'main'))
      .toEqual(expect.objectContaining({ command: 'AGENT', ref: 'main', agentInput: agent }));
  });
  it('preserves optional agent input keys', () => {
    const input = { ...agent, task: 'x', model: 'reviewer', modelAliases: { reviewer: 'acp:claude' }, timeoutSec: 600 };
    expect(normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', ref: 'feat/flow-a', agent: input }), 'main'))
      .toEqual(expect.objectContaining({ ref: 'feat/flow-a', agentInput: input }));
  });
  it.each<[Partial<DispatchFleetJobDto>, string]>([
    [{ agent: undefined }, 'agent required for AGENT'],
    [{ agent: null as unknown as DispatchFleetJobDto['agent'] }, 'agent required for AGENT'],
    [{ command: 'PLAN', planFrom: 'docs/a.md', agent }, 'agent is only for AGENT'],
    [{ command: 'AGENT', agent, bashMode: 'gated' }, 'bashMode must be raw for AGENT'],
    [{ command: 'AGENT', agent, ticketRefs: ['KD-1'] }, 'ticketRefs is not for AGENT'],
    [{ command: 'AGENT', agent, planFrom: 'docs/a.md' }, 'planFrom is only for PLAN'],
    [{ command: 'AGENT', agent, prNumber: 2 }, 'prNumber is only for REVIEW and FIX'],
  ])('rejects incompatible AGENT dispatch %#', (over, reason) => {
    expect(() => normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent, ...over }), 'main'))
      .toThrow(expect.objectContaining({ args: { reason } }));
  });
  it.each(['-x', 'a b', 'a..b', 'n'.repeat(129)])('rejects invalid agent name %s', (name) => {
    expect(() => normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, name } }), 'main'))
      .toThrow(expect.objectContaining({ args: { reason: 'agent.name' } }));
  });
  it('accepts plugin-qualified agent names unchanged', () => {
    expect(normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, name: 'plugin:spec-reviewer' } }), 'main').agentInput?.name)
      .toBe('plugin:spec-reviewer');
  });
  it.each(['', '   \n', 't'.repeat(16_385), 'review\u0000this'])('rejects invalid agent task %#', (task) => {
    expect(() => normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, task } }), 'main'))
      .toThrow(expect.objectContaining({ args: { reason: 'agent.task' } }));
  });
  it('accepts a maximum-length task unchanged', () => {
    const task = 't'.repeat(16_384);
    expect(normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, task } }), 'main').agentInput?.task).toBe(task);
  });
  it('accepts a multi-line task unchanged (only U+0000 is refused as text)', () => {
    const task = 'Review this:\n\t1. the spec\n2. the PRD — é';
    expect(normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, task } }), 'main').agentInput?.task).toBe(task);
  });
  it.each(['fast model', '', 'm'.repeat(201), 'model\u0000x'])('rejects invalid agent model %#', (model) => {
    expect(() => normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, model } }), 'main'))
      .toThrow(expect.objectContaining({ args: { reason: 'agent.model' } }));
  });
  it('accepts an ACP model unchanged', () => {
    expect(normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, model: 'acp:claude' } }), 'main').agentInput?.model).toBe('acp:claude');
  });
  it('does not treat an unknown ACP provider as a generic provider/model target', () => {
    expect(isModelAliasTarget('acp:bogus/gpt-5.4')).toBe(false);
    expect(() => normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, modelAliases: { reviewer: 'acp:bogus/gpt-5.4' } } }), 'main'))
      .toThrow(expect.objectContaining({ args: { reason: 'agent.modelAliases' } }));
  });
  it.each(['not-a-model', 'acp:bogus', 'openai/gpt 5', 'acp:claude [high]', 'openai/gpt\u00005.4'])('rejects model alias target %s', (target) => {
    expect(() => normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, modelAliases: { reviewer: target } } }), 'main'))
      .toThrow(expect.objectContaining({ args: { reason: 'agent.modelAliases' } }));
  });
  it.each(['acp:claude', 'acp:codex/gpt-5.4', 'openai/gpt-5.4[high]', 'opencode-go/deepseek-v4.1-flash'])('accepts alias target %s', (target) => {
    const modelAliases = { reviewer: target };
    expect(normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, modelAliases } }), 'main').agentInput?.modelAliases).toEqual(modelAliases);
  });
  it('rejects invalid alias keys and more than eight aliases', () => {
    expect(() => normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, modelAliases: { '-bad': 'acp:claude' } } }), 'main'))
      .toThrow(expect.objectContaining({ args: { reason: 'agent.modelAliases' } }));
    const nine = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`a${i}`, 'acp:claude']));
    expect(() => normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, modelAliases: nine } }), 'main'))
      .toThrow(expect.objectContaining({ args: { reason: 'agent.modelAliases' } }));
  });
  it('accepts eight aliases', () => {
    const aliases = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`a${i}`, 'acp:claude']));
    expect(normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, modelAliases: aliases } }), 'main').agentInput?.modelAliases).toEqual(aliases);
  });
  it.each([59, 86_401, 60.5])('rejects invalid timeout %s', (timeoutSec) => {
    expect(() => normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, timeoutSec } }), 'main'))
      .toThrow(expect.objectContaining({ args: { reason: 'agent.timeoutSec' } }));
  });
  it.each([60, 86_400])('accepts timeout boundary %s', (timeoutSec) => {
    expect(normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: { ...agent, timeoutSec } }), 'main').agentInput?.timeoutSec).toBe(timeoutSec);
  });
  it('rejects malformed agent objects and optional field types with field-specific reasons', () => {
    for (const [agentInput, reason] of [
      [{ name: 7, task: 'x' }, 'agent.name'],
      [{ name: 'valid', task: 7 }, 'agent.task'],
      [{ name: 'valid', task: 'x', model: 3 }, 'agent.model'],
      [{ name: 'valid', task: 'x', modelAliases: ['acp:claude'] }, 'agent.modelAliases'],
      [{ name: 'valid', task: 'x', timeoutSec: '60' }, 'agent.timeoutSec'],
      [[], 'agent.name'],
    ] as const) {
      expect(() => normalizeDispatch(dto({ command: 'AGENT', feature: 'flow-a', agent: agentInput as never }), 'main'))
        .toThrow(expect.objectContaining({ args: { reason } }));
    }
  });
  it('returns null agent input for RUN', () => expect(normalizeDispatch(dto(), 'main').agentInput).toBeNull());
  it('keeps RUN bash mode and cost unaffected by AGENT-only bounds', () => {
    const out = normalizeDispatch(dto({ bashMode: 'gated', feature: 'legacy', maxCostUsd: 1 }), 'main');
    expect(out).toMatchObject({ bashMode: 'gated', maxCostUsd: '1', agentInput: null });
  });
  it('keeps the existing PLAN dispatch shape with additive null agentInput', () => {
    expect(normalizeDispatch(dto({ command: 'PLAN', feature: 'legacy', planFrom: 'specs/legacy.md' }), 'main')).toEqual(expect.objectContaining({
      command: 'PLAN', feature: 'legacy', ref: 'main', planFrom: 'specs/legacy.md', bashMode: 'raw', agentInput: null,
    }));
  });
});

describe('bashMode and approvalTimeoutSec (S1.5 §1.6)', () => { 
  const run = { repoId: 'r1', command: 'RUN' as const, feature: 'f', maxCostUsd: 5 };

  it('defaults to raw and 600 s', () => {
    expect(normalizeDispatch(run, 'main')).toEqual(expect.objectContaining({ bashMode: 'raw', approvalTimeoutSec: 600 }));
  });
  it.each(['gated', 'escalate'] as const)('keeps %s with its timeout for RUN', (bashMode) => {
    expect(normalizeDispatch({ ...run, bashMode, approvalTimeoutSec: 90 }, 'main'))
      .toEqual(expect.objectContaining({ bashMode, approvalTimeoutSec: 90 }));
  });
  it('refuses a non-raw PLAN', () => {
    expect(() => normalizeDispatch({ ...run, command: 'PLAN', planFrom: 'docs/s.md', bashMode: 'escalate' }, 'main'))
      .toThrow(expect.objectContaining({ args: { reason: 'bashMode must be raw for PLAN' } }));
  });
  it('stores the timeout of a raw job too (unused)', () => {
    expect(normalizeDispatch({ ...run, approvalTimeoutSec: 45 }, 'main').approvalTimeoutSec).toBe(45);
  });
});

describe('normalizeDispatch for PHASE (missions)', () => {
  const phase = {
    branch: 'mission/demo', missionName: 'demo', number: 1, task: 'Do the next step', model: 'provider/model',
    timeoutSec: 3600, protectedPaths: ['.github/workflows/**'],
  };
  const phaseDto = (over: Record<string, unknown> = {}): DispatchInput =>
    ({ repoId: 'repo-1', command: 'PHASE', feature: 'mission-demo', maxCostUsd: 5, ...over }) as DispatchInput;

  it('the public dispatch route refuses PHASE', () => {
    const errors = validateSync(plainToInstance(DispatchFleetJobDto, { repoId: 'repo-1', command: 'PHASE', feature: 'x', maxCostUsd: 5 }));
    expect(errors.map((e) => e.property)).toContain('command');
  });

  it('refuses a PHASE command that has no phase from the caller', () => {
    expect(() => normalizeDispatch(phaseDto(), 'main')).toThrow(ValidationAppException);
  });

  it('refuses a phase on another command', () => {
    expect(() => normalizeDispatch(dto(), 'main', phase)).toThrow(ValidationAppException);
  });

  it('creates a PHASE job from the phase, on its branch', () => {
    expect(normalizeDispatch(phaseDto(), 'main', phase)).toEqual(expect.objectContaining({
      command: 'PHASE', ref: 'mission/demo', feature: 'mission-demo', planFrom: null, bashMode: 'raw', agentInput: null, phaseInput: phase,
    }));
  });

  it.each([
    ['ref', { ref: 'main' }], ['planFrom', { planFrom: 'docs/plan.md' }], ['prNumber', { prNumber: 3 }],
    ['bashMode', { bashMode: 'gated' }], ['agent', { agent: { name: 'a', task: 't' } }], ['ticketRefs', { ticketRefs: ['A-1'] }],
  ])('refuses %s on a PHASE job', (_name, over) => {
    expect(() => normalizeDispatch(phaseDto(over), 'main', phase)).toThrow(ValidationAppException);
  });
});

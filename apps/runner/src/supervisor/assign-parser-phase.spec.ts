import { describe, expect, test } from 'bun:test';
import type { FleetCommandOut, FleetJobKindName, PhaseAssign } from '@nathapp/fleet-protocol';
import { assignFor } from '../../test/helpers/assign';
import { parseAssign } from './assign-parser';

const cmd = (payload: unknown): FleetCommandOut => ({ commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1, payload: payload as never });

const PHASE: PhaseAssign = {
  branch: 'mission/demo', missionName: 'demo', number: 2, task: 'Build the next step.', model: 'provider/model',
  timeoutSec: 3600, protectedPaths: ['.github/workflows/**'],
};
const payload = (over: Record<string, unknown> = {}, phase: unknown = PHASE): Record<string, unknown> =>
  ({ ...assignFor('PHASE', { ref: 'mission/demo', feature: 'demo' }), phase, ...over });
const parse = (over: Record<string, unknown> = {}, phase: unknown = PHASE) => parseAssign(cmd(payload(over, phase)));
const REFUSED = { ok: false, detail: 'invalid phase' } as const;

describe('parseAssign PHASE', () => {
  test('keeps the validated phase block and nothing else of it', () => {
    const parsed = parse({}, { ...PHASE, extra: 'dropped' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.assign.command).toBe('PHASE');
    expect(parsed.assign.phase).toEqual(PHASE);
  });

  test('a rule override travels with a PHASE, as with every nax command', () => {
    const ruleOverride = { sha256: 'a'.repeat(64), rulesMode: 'merge', rules: [] };
    const parsed = parse({ ruleOverride });
    expect(parsed.ok && parsed.assign.ruleOverride).toEqual(ruleOverride as never);
  });

  test('a PHASE without its phase block is refused', () => {
    expect(parseAssign(cmd(assignFor('PHASE')))).toEqual(REFUSED);
  });

  test.each(['RUN', 'PLAN', 'REVIEW', 'FIX', 'AGENT', 'CONFIG_EDIT', 'THREAD'] as const)('a %s with a phase block is refused', (command: FleetJobKindName) => {
    const extra = command === 'REVIEW' || command === 'FIX' ? { review: { prNumber: 1, botLogin: 'koda-fleet[bot]' } }
      : command === 'AGENT' ? { agent: { name: 'a', task: 't' } } : {};
    expect(parseAssign(cmd({ ...assignFor(command), ...extra, phase: PHASE }))).toEqual(REFUSED);
  });

  test.each(['gated', 'escalate'] as const)('a relay bashMode %s is refused', (bashMode) => {
    expect(parse({ bashMode })).toEqual({ ok: false, detail: 'invalid bashMode' });
  });

  test.each([
    ['an agent block', { agent: { name: 'a', task: 't' } }, 'agent'],
    ['a planFrom', { planFrom: 'docs/spec.md' }, 'invalid planFrom'],
    ['a review block', { review: { prNumber: 1, botLogin: 'koda-fleet[bot]' } }, 'invalid review'],
    ['an expectBranch', { expectBranch: 'mission/demo' }, 'invalid expectBranch'],
  ])('a PHASE with %s is refused', (_label, over, detail) => {
    expect(parse(over)).toEqual({ ok: false, detail });
  });

  test.each<[string, Partial<Record<keyof PhaseAssign, unknown>>]>([
    ['an empty branch', { branch: '' }],
    ['a branch with a control character', { branch: 'mission/demo\n' }],
    ['an upper-case mission name', { missionName: 'Demo' }],
    ['a mission name over 48 characters', { missionName: 'a'.repeat(49) }],
    ['phase number 0', { number: 0 }],
    ['a fractional phase number', { number: 1.5 }],
    ['an empty task', { task: '   ' }],
    ['a task with a NUL', { task: 'a\u0000b' }],
    ['a task over the bound', { task: 'a'.repeat(262_145) }],
    ['an external agent model', { model: 'acp:claude' }],
    ['a model with a space', { model: 'a b' }],
    ['an option-shaped model', { model: '--json' }],
    ['a timeout under 60', { timeoutSec: 59 }],
    ['a timeout over a day', { timeoutSec: 86_401 }],
    ['protected paths that are no list', { protectedPaths: 'x' }],
    ['an empty protected path', { protectedPaths: [''] }],
    ['a protected pattern that starts with a wildcard', { protectedPaths: ['**/config.json'] }],
    ['a protected pattern whose first segment holds one', { protectedPaths: ['.nax*/config.json'] }],
    ['a protected pattern with a leading slash', { protectedPaths: ['/ci.yml'] }],
    // The API's start refuses the same patterns (protected-paths.spec.ts).
    ['a protected pattern with a parent segment', { protectedPaths: ['deploy/../ci.yml'] }],
    ['a protected pattern that starts with a parent segment', { protectedPaths: ['../ci.yml'] }],
    ['a protected pattern with a backslash', { protectedPaths: ['deploy\\ci.yml'] }],
    ['a protected pattern with a control character', { protectedPaths: ['deploy/ci\n.yml'] }],
    ['a protected pattern with pathspec magic', { protectedPaths: [':(exclude)deploy'] }],
    ['too many protected paths', { protectedPaths: Array.from({ length: 257 }, (_, i) => `p${i}`) }],
  ])('refuses %s', (_label, over) => {
    expect(parse({}, { ...PHASE, ...over })).toEqual(REFUSED);
  });
});

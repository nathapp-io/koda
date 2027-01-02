import { ValidationAppException } from '@nathapp/nestjs-common';
import { describe, expect, it } from 'vitest';
import { parseFlowInput } from './flow-input';
import enFleet from '../../i18n/en/fleet.json';
import zhFleet from '../../i18n/zh/fleet.json';

const threadBody = (patch: Record<string, unknown> = {}) => ({ features: [{ feature: 'flow-a', specPath: '.nax/features/flow-a/spec.md' }], roles: { reviewer: 'acp:claude', supervisor: 'native:fast' }, costCapUsd: 25, ...patch });
const naxBody = (patch: Record<string, unknown> = {}) => ({ ...threadBody(), remoteUrl: 'https://github.com/org/repo.git', branch: 'feat/flow-a', specSha: 'a'.repeat(40), ...patch });
function reason(fn: () => unknown): string {
  try { fn(); } catch (error) { expect(error).toBeInstanceOf(ValidationAppException); return (error as { args: { reason: string } }).args.reason; }
  throw new Error('Expected validation failure');
}
describe('parseFlowInput', () => {
  it('AC-1 normalizes defaults and cap data', () => { const parsed = parseFlowInput(threadBody(), 'THREAD'); expect(parsed.features).toEqual([{ feature: 'flow-a', specPath: '.nax/features/flow-a/spec.md', dependsOn: [] }]); expect(parsed.costCapUsd).toBe('25'); expect(JSON.parse(JSON.stringify(parsed))).toEqual(parsed); });
  it('#849: keeps the tickets of a feature, and tells an absent list from an empty one', () => {
    const row = { feature: 'flow-a', specPath: 'a.md' };
    const parsed = (tickets?: unknown) => parseFlowInput(threadBody({ features: [{ ...row, ...(tickets === undefined ? {} : { tickets }) }] }), 'THREAD').features[0];
    expect(parsed(['key-1', ' KEY-2 ', 'KEY-1']).tickets).toEqual(['KEY-1', 'KEY-2']);
    expect(parsed([]).tickets).toEqual([]);
    expect(parsed()).not.toHaveProperty('tickets');
  });

  it('#849: rejects tickets that are not a list of up to 20 refs', () => {
    for (const tickets of ['KEY-1', [1], ['nope'], Array.from({ length: 21 }, (_, i) => `KEY-${i + 1}`)]) {
      expect(reason(() => parseFlowInput(threadBody({ features: [{ feature: 'flow-a', specPath: 'a.md', tickets }] }), 'THREAD'))).toBe('features.0.tickets');
    }
  });

  it('round-trips normalized thread and nax inputs', () => {
    for (const [body, entry] of [[threadBody(), 'THREAD'], [naxBody(), 'NAX']] as const) {
      const normalized = parseFlowInput(body, entry);
      expect(parseFlowInput(JSON.parse(JSON.stringify(normalized)), entry)).toEqual(normalized);
    }
  });
  it.each(['./docs/spec.md', 'docs//spec.md', 'docs/./spec.md'])('canonicalizes accepted POSIX spec alias %s for both entries', (specPath) => {
    for (const entry of ['THREAD', 'NAX'] as const) {
      const parsed = parseFlowInput(naxBody({ features: [{ feature: 'flow-a', specPath }] }), entry);
      expect(parsed.features[0].specPath).toBe('docs/spec.md');
      expect(parseFlowInput(parsed, entry)).toEqual(parsed);
    }
  });
  it('provides localized validation messages in both locales', () => {
    expect(enFleet.flowInput['-2']).toContain('{reason}');
    expect(zhFleet.flowInput['-2']).toContain('{reason}');
  });
  it('rejects a NUL in specPath', () => {
    expect(reason(() => parseFlowInput(threadBody({ features: [{ feature: 'flow-a', specPath: `a${String.fromCharCode(0)}.md` }] }), 'THREAD'))).toBe('features.0.specPath');
  });
  it('AC-2 rejects zero features', () => expect(reason(() => parseFlowInput(threadBody({ features: [] }), 'THREAD'))).toBe('features'));
  it('AC-3 rejects over 20 features', () => expect(reason(() => parseFlowInput(threadBody({ features: Array.from({ length: 21 }, (_, i) => ({ feature: `f${i}`, specPath: `f${i}.md` })) }), 'THREAD'))).toBe('features'));
  it('AC-4 rejects invalid feature grammar', () => expect(reason(() => parseFlowInput(threadBody({ features: [{ feature: '-flow', specPath: 'x.md' }] }), 'THREAD'))).toBe('features.0.feature'));
  it('AC-5 rejects duplicate features', () => expect(reason(() => parseFlowInput(threadBody({ features: [{ feature: 'flow-a', specPath: 'a.md' }, { feature: 'flow-a', specPath: 'b.md' }] }), 'THREAD'))).toBe('features.1.feature'));
  it('AC-6 rejects unsafe or non-markdown paths', () => { for (const specPath of ['../x.md', '/abs/spec.md', 'spec.txt']) expect(reason(() => parseFlowInput(threadBody({ features: [{ feature: 'flow-a', specPath }] }), 'THREAD'))).toBe('features.0.specPath'); });
  it('AC-7 rejects dependency on a later feature', () => expect(reason(() => parseFlowInput(threadBody({ features: [{ feature: 'a', specPath: 'a.md' }, { feature: 'b', specPath: 'b.md', dependsOn: ['c'] }, { feature: 'c', specPath: 'c.md' }] }), 'THREAD'))).toBe('features.1.dependsOn'));
  it('AC-8 rejects self dependency', () => expect(reason(() => parseFlowInput(threadBody({ features: [{ feature: 'a', specPath: 'a.md' }, { feature: 'b', specPath: 'b.md', dependsOn: ['b'] }] }), 'THREAD'))).toBe('features.1.dependsOn'));
  it('AC-9 requires reviewer role', () => expect(reason(() => parseFlowInput(threadBody({ roles: { supervisor: 'native:fast' } }), 'THREAD'))).toBe('roles.reviewer'));
  it('AC-10 rejects spaces in roles', () => expect(reason(() => parseFlowInput(threadBody({ roles: { reviewer: 'acp:claude', supervisor: 'bad role' } }), 'THREAD'))).toBe('roles.supervisor'));
  it('AC-11 rejects invalid caps', () => { for (const costCapUsd of [0, -1, 1000.01, 1.00001]) expect(reason(() => parseFlowInput(threadBody({ costCapUsd }), 'THREAD'))).toBe('costCapUsd'); });
  it('AC-12 accepts boundary caps', () => { expect(parseFlowInput(threadBody({ costCapUsd: 1000 }), 'THREAD').costCapUsd).toBe('1000'); expect(parseFlowInput(threadBody({ costCapUsd: 0.0001 }), 'THREAD').costCapUsd).toBe('0.0001'); });
  it('AC-13 rejects malformed spec sha', () => expect(reason(() => parseFlowInput(naxBody({ specSha: 'a'.repeat(39) }), 'NAX'))).toBe('specSha'));
  it('AC-14 rejects malformed branch', () => expect(reason(() => parseFlowInput(naxBody({ branch: 'feat/..x' }), 'NAX'))).toBe('branch'));
  it('AC-1 rejects a later feature that collides with the NAX flow branch', () => {
    expect(reason(() => parseFlowInput(naxBody({
      branch: 'feat/b',
      features: [{ feature: 'a', specPath: 'a.md' }, { feature: 'b', specPath: 'b.md' }],
    }), 'NAX'))).toBe('features.1.feature');
  });
  it('AC-2 accepts the first feature as the NAX flow branch', () => {
    expect(parseFlowInput(naxBody({
      branch: 'feat/a',
      features: [{ feature: 'a', specPath: 'a.md' }, { feature: 'b', specPath: 'b.md' }],
    }), 'NAX').branch).toBe('feat/a');
  });
  it('AC-15 maps unsupported remote URL to its property', () => expect(reason(() => parseFlowInput(naxBody({ remoteUrl: 'git@github.com:org/repo.git' }), 'NAX'))).toBe('remoteUrl'));
});

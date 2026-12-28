import { AGENT_RESULT_LIMITS } from './agent-jobs';
import { parsePhaseResult, PHASE_RESULT_LIMITS, phaseInputOf } from './phase-jobs';

const result = {
  outcome: 'green', gates: [{ name: 'test', status: 'passed' }], violations: [], progressed: true,
  output: 'done', costUsd: '0.0100',
};
const violation = { ...result, outcome: 'protected_paths', gates: [], violations: ['.gitlab-ci.yml'], diff: 'diff --git a b' };

describe('parsePhaseResult', () => {
  it('keeps a valid result', () => {
    expect(parsePhaseResult(result)).toEqual(result);
    expect(parsePhaseResult(violation)).toEqual(violation);
    const unavailable = { ...result, outcome: 'red', gates: [], gatesUnavailable: true };
    expect(parsePhaseResult(unavailable)).toEqual(unavailable);
  });

  it('drops fields it does not know', () => {
    expect(parsePhaseResult({ ...result, extra: 'x', gates: [{ name: 'test', status: 'passed', log: 'x' }] })).toEqual(result);
  });

  it.each([
    ['outcome', { outcome: 'failed' }],
    ['gates', { gates: 'none' }],
    ['gate status', { gates: [{ name: 'test', status: 'skipped' }] }],
    ['gate name', { gates: [{ name: 'n'.repeat(PHASE_RESULT_LIMITS.maxGateNameChars + 1), status: 'passed' }] }],
    ['gate count', { gates: Array.from({ length: PHASE_RESULT_LIMITS.maxGates + 1 }, () => ({ name: 't', status: 'passed' })) }],
    ['gatesUnavailable', { gatesUnavailable: false }],
    ['violation count', { violations: Array.from({ length: PHASE_RESULT_LIMITS.maxViolations + 1 }, () => 'a') }],
    ['violation length', { violations: ['a'.repeat(PHASE_RESULT_LIMITS.maxViolationPathChars + 1)] }],
    ['progressed', { progressed: 'yes' }],
    ['output', { output: 'a'.repeat(AGENT_RESULT_LIMITS.maxOutputBytes + 1) }],
    ['costUsd', { costUsd: 'free' }],
    ['diff of a green phase', { diff: 'diff' }],
  ])('refuses a result with a bad %s', (_name, over) => {
    expect(parsePhaseResult({ ...result, ...over })).toBeNull();
  });

  it('counts the diff in bytes', () => {
    expect(parsePhaseResult({ ...violation, diff: 'a'.repeat(PHASE_RESULT_LIMITS.maxDiffBytes) })).not.toBeNull();
    expect(parsePhaseResult({ ...violation, diff: '\u00e9'.repeat(PHASE_RESULT_LIMITS.maxDiffBytes / 2 + 1) })).toBeNull();
  });
});

describe('phaseInputOf', () => {
  const input = {
    branch: 'mission/demo', missionName: 'demo', number: 1, task: 'Do it', model: 'provider/model',
    timeoutSec: 3600, protectedPaths: ['.github/**'],
  };

  it('reads a stored input and refuses a partial one', () => {
    expect(phaseInputOf(input)).toEqual(input);
    expect(phaseInputOf(null)).toBeNull();
    for (const key of Object.keys(input)) expect(phaseInputOf({ ...input, [key]: undefined })).toBeNull();
    expect(phaseInputOf({ ...input, protectedPaths: [1] })).toBeNull();
  });
});

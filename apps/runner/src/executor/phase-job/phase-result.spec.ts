import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PhaseJobResult, SnapshotEventPayload } from '@nathapp/fleet-protocol';
import { git as sh, isolateGit } from '../../../test/helpers/git-fixture';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { createGit } from '../git';
import { SYNC_LIMITS } from '../../sync/batch';
import { fitPhaseSnapshot, readPhaseReport } from './phase-result';
import { writePhaseState } from './phase-state';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

async function world(changed: readonly string[] = ['a.ts'], options: { gates?: unknown; exitCode?: number; started?: boolean } = {}) {
  const base = await tmp.make('phase-result');
  const work = join(base, 'work');
  const jobDir = join(base, 'job');
  await mkdir(work);
  await mkdir(jobDir);
  await sh(work, 'init', '-q', '-b', 'main');
  await sh(work, 'commit', '-q', '--allow-empty', '-m', 'seed');
  const startSha = await sh(work, 'rev-parse', 'HEAD');
  for (const path of changed) {
    await mkdir(dirname(join(work, path)), { recursive: true });
    await writeFile(join(work, path), 'x\n');
  }
  await sh(work, 'add', '-A');
  await sh(work, 'commit', '-q', '--allow-empty', '-m', 'phase');
  const gatedSha = await sh(work, 'rev-parse', 'HEAD');
  const mirrorDir = join(base, 'mirror');
  await sh(base, 'clone', '-q', '--mirror', '--no-local', work, mirrorDir);
  await writePhaseState(jobDir, { startSha, defaultSha: startSha, mergeConflict: false, gitConfig: '', gitAttributes: null, gitWorktreeConfig: null, gatedSha });
  await writeFile(join(jobDir, 'nax.stdout'), JSON.stringify({ agent: 'koda-job-phase', status: 'completed', output: 'did it\u0000', deniedAsks: [], costUsd: 0.5 }));
  if (options.started !== false) {
    await writeFile(join(jobDir, 'gates.stdout'), JSON.stringify(options.gates ?? { gates: [{ name: 'test', status: 'passed' }] }));
    await writeFile(join(jobDir, 'gates-exit.json'), JSON.stringify({ exitCode: options.exitCode ?? 0, timedOut: false }));
  }
  const read = () => readPhaseReport({ git: createGit(), jobDir, mirrorDir, missionName: 'demo' });
  return { jobDir, read };
}
const resultOf = async (read: () => ReturnType<typeof readPhaseReport>) => {
  const report = await read();
  if (report.kind !== 'judged') throw new Error(report.reason);
  return report;
};

describe('readPhaseReport', () => {
  test('a green phase', async () => {
    const w = await world();
    expect(await w.read()).toEqual({
      kind: 'judged', unavailable: null,
      result: { outcome: 'green', gates: [{ name: 'test', status: 'passed' }], violations: [], progressed: true, output: 'did it\uFFFD', costUsd: '0.5000' },
    });
  });

  test('a red phase', async () => {
    const w = await world(['a.ts'], { gates: { gates: [{ name: 'test', status: 'failed' }] }, exitCode: 2 });
    expect((await resultOf(w.read)).result.outcome).toBe('red');
  });

  test.each<[string, string[], boolean]>([
    ['nothing', [], false],
    ['only the mission folder', ['docs/mission/demo/ledger.md'], false],
    ['another mission folder', ['docs/mission/other/ledger.md'], true],
    ['a file beside the mission folder', ['docs/mission/demo/ledger.md', 'docs/mission/demo.md'], true],
  ])('progressed for a change of %s', async (_label, changed, progressed) => {
    const w = await world(changed);
    expect((await resultOf(w.read)).result.progressed).toBe(progressed);
  });

  test('gates that could not answer say so', async () => {
    const w = await world(['a.ts'], { gates: { error: 'no profile' }, exitCode: 1 });
    const report = await resultOf(w.read);
    expect(report.unavailable).toBe('no profile');
    expect(report.result).toMatchObject({ outcome: 'red', gates: [], gatesUnavailable: true });
  });

  test('a long violation path is cut between characters', async () => {
    const w = await world(['a.ts'], { started: false });
    await writeFile(join(w.jobDir, 'phase-violations.json'), JSON.stringify({ paths: [`p${'\u{1F600}'.repeat(300)}`], diff: '' }));
    const path = (await resultOf(w.read)).result.violations[0] ?? '';
    expect(path.length).toBe(511);
    expect(/[\uD800-\uDBFF]$/.test(path)).toBe(false);
  });

  test('violations are the result, whatever else is on disk', async () => {
    const w = await world(['a.ts'], { started: false });
    await writeFile(join(w.jobDir, 'phase-violations.json'), JSON.stringify({ paths: ['p'.repeat(600)], diff: '+x' }));
    const report = await resultOf(w.read);
    expect(report.result).toMatchObject({ outcome: 'protected_paths', gates: [], violations: ['p'.repeat(512)], diff: '+x' });
  });

  test('no gate step and no violation is a failure', async () => {
    const w = await world(['a.ts'], { started: false });
    expect(await w.read()).toEqual({ kind: 'failed', reason: 'gates did not run' });
  });
});

const size = (snapshot: SnapshotEventPayload) => Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
const snapshotOf = (over: Partial<PhaseJobResult>): SnapshotEventPayload => ({
  costSpentUsd: '1.0000', resultBranch: 'mission/demo', resultSha: 'a'.repeat(40),
  phaseResult: { outcome: 'protected_paths', gates: [], violations: ['a'], progressed: true, output: 'END', ...over },
});

describe('fitPhaseSnapshot', () => {
  test('leaves one that fits', () => {
    const snapshot = snapshotOf({ diff: 'd' });
    expect(fitPhaseSnapshot(snapshot)).toEqual(snapshot);
  });

  test('cuts the diff before the output', () => {
    const output = `${'o'.repeat(5_000)}END`;
    const fitted = fitPhaseSnapshot(snapshotOf({ diff: 'd'.repeat(16_384), output }));
    expect(size(fitted)).toBeLessThanOrEqual(SYNC_LIMITS.payloadBytes);
    expect(size(fitted)).toBeGreaterThan(SYNC_LIMITS.payloadBytes - 100);
    expect(fitted.phaseResult?.output).toBe(output);
    expect(fitted.phaseResult?.diff?.startsWith('ddd')).toBe(true);
  });

  test('then keeps the end of the output, also when every byte of it is escaped', () => {
    const fitted = fitPhaseSnapshot(snapshotOf({ diff: 'd'.repeat(100), output: `${'"\n'.repeat(8_000)}END` }));
    expect(size(fitted)).toBeLessThanOrEqual(SYNC_LIMITS.payloadBytes);
    expect(fitted.phaseResult?.diff).toBeUndefined();
    expect(fitted.phaseResult?.output.endsWith('END')).toBe(true);
    expect(fitted.phaseResult?.output.length).toBeGreaterThan(1_000);
  });

  test('drops violation paths before the output is emptied, so the report block survives', () => {
    const violations = Array.from({ length: 50 }, (_, index) => `${index}/${'p'.repeat(500)}`);
    const output = `${'o'.repeat(3_000)}\n\`\`\`json\n{"status":"blocked"}\n\`\`\``;
    const fitted = fitPhaseSnapshot(snapshotOf({ violations, output, diff: '+x' }));
    expect(size(fitted)).toBeLessThanOrEqual(SYNC_LIMITS.payloadBytes);
    expect(fitted.phaseResult?.output).toBe(output);
    expect(fitted.phaseResult?.violations.length).toBeGreaterThan(0);
  });

  test('cuts gate names when the paths are not enough, and never half a character', () => {
    const gates = Array.from({ length: 32 }, (_, index) => ({ name: `${index}-${'\u{1F600}'.repeat(62)}`, status: 'passed' as const }));
    const output = `${'\u{1F600}'.repeat(2_000)}END`;
    const fitted = fitPhaseSnapshot(snapshotOf({ outcome: 'green', gates, violations: [], output }));
    expect(size(fitted)).toBeLessThanOrEqual(SYNC_LIMITS.payloadBytes);
    expect(fitted.phaseResult?.gates).toHaveLength(32);
    expect(fitted.phaseResult?.gates.every((gate) => !/[\uD800-\uDFFF]/u.test(gate.name))).toBe(true);
    expect(fitted.phaseResult?.output.endsWith('END')).toBe(true);
    expect(Buffer.byteLength(fitted.phaseResult?.output ?? '')).toBeGreaterThan(3_000);
  });

  test('then drops violation paths from the end', () => {
    const violations = Array.from({ length: 50 }, (_, index) => `${index}/${'p'.repeat(500)}`);
    const fitted = fitPhaseSnapshot(snapshotOf({ violations, output: 'o'.repeat(100) }));
    expect(size(fitted)).toBeLessThanOrEqual(SYNC_LIMITS.payloadBytes);
    expect(fitted.phaseResult?.violations[0]).toBe(violations[0]);
    expect(fitted.phaseResult?.violations.length).toBeGreaterThan(20);
  });
});

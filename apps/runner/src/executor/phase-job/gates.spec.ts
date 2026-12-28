import { afterAll, describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PhaseGate } from '@nathapp/fleet-protocol';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { gateArgv, isGateCommand, parseGates, readGateVerdict } from './gates';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

// The documents of `nax gates run --json`, nax 0.96.26.
const report = (passed: boolean, gates: unknown[]) =>
  `${JSON.stringify({ projectDir: '/w/acme/app', passed, gates, summary: { passed: 0, failed: 0, notRun: 0, timedOut: 0 } })}\n`;
const LINT = { name: 'lint', status: 'passed', exitCode: 0, durationMs: 7 };
const TEST = { name: 'test', status: 'passed', exitCode: 0, durationMs: 3 };
const GREEN = report(true, [LINT, TEST]);
const RED = report(false, [
  { name: 'build', status: 'not-run', exitCode: 127, durationMs: 8, outputTail: '/bin/sh: nosuchcommand_x: command not found' },
  { name: 'lint', status: 'failed', exitCode: 3, durationMs: 3, outputTail: 'boom' },
  TEST,
]);
const NONE = report(false, []);
const PASSED_GATES: PhaseGate[] = [{ name: 'lint', status: 'passed' }, { name: 'test', status: 'passed' }];
const RED_GATES: PhaseGate[] = [{ name: 'build', status: 'not-run' }, { name: 'lint', status: 'failed' }, { name: 'test', status: 'passed' }];

describe('parseGates', () => {
  test('exit 0 is green, with names and statuses only', () => {
    expect(parseGates(0, GREEN)).toEqual({ kind: 'green', gates: PASSED_GATES });
  });

  test('exit 2 with a failed gate is red with its gates', () => {
    expect(parseGates(2, RED)).toEqual({ kind: 'red', gates: RED_GATES });
  });

  test.each([0, 2, null])('exit %p with no gate is unavailable', (code) => {
    expect(parseGates(code, NONE)).toEqual({ kind: 'unavailable', reason: 'no gates configured' });
  });

  test("exit 1 is unavailable with nax's error text", () => {
    expect(parseGates(1, '{"error":"Project not trusted: acme/app"}\n')).toEqual({ kind: 'unavailable', reason: 'Project not trusted: acme/app' });
  });

  test.each([0, 1, 2, null])('exit %p with unreadable output is unavailable', (code) => {
    for (const text of ['', 'boom', '{"gates":[{"name":"lint","status":"odd"}]}', GREEN.slice(0, 40)]) {
      expect(parseGates(code, text).kind).toBe('unavailable');
    }
  });

  test('any other exit code is unavailable', () => {
    expect(parseGates(143, GREEN)).toEqual({ kind: 'unavailable', reason: 'gates exited 143' });
  });

  test('without an exit code green needs every gate passed, and another report is red', () => {
    expect(parseGates(null, GREEN)).toEqual({ kind: 'green', gates: PASSED_GATES });
    expect(parseGates(null, RED)).toEqual({ kind: 'red', gates: RED_GATES });
  });

  test('keeps to the bounds of a phase result, and judges the gates it drops', () => {
    const many = Array.from({ length: 40 }, (_, index) => ({ name: `g${index}-${'x'.repeat(200)}`, status: index === 39 ? 'timed-out' : 'passed' }));
    const parsed = parseGates(null, report(false, many));
    expect(parsed.kind).toBe('red');
    expect(parsed.kind === 'unavailable' ? [] : parsed.gates.map((gate) => gate.name.length)).toEqual(Array.from({ length: 32 }, () => 128));
  });
});

describe('readGateVerdict', () => {
  async function jobDir(files: Record<string, string>): Promise<string> {
    const dir = await tmp.make('gate-verdict');
    for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
    return dir;
  }

  test('reads the output with the recorded exit code', async () => {
    const dir = await jobDir({ 'gates.stdout': GREEN, 'gates-exit.json': '{"exitCode":2,"timedOut":false}' });
    expect((await readGateVerdict(dir)).kind).toBe('red');
  });

  test('gates that ran past their time are unavailable, whatever they wrote', async () => {
    const dir = await jobDir({ 'gates.stdout': GREEN, 'gates-exit.json': '{"exitCode":0,"timedOut":true}' });
    expect(await readGateVerdict(dir)).toEqual({ kind: 'unavailable', reason: 'timed out' });
  });

  test('no recorded exit is judged from the output alone', async () => {
    expect((await readGateVerdict(await jobDir({ 'gates.stdout': GREEN }))).kind).toBe('green');
    expect((await readGateVerdict(await jobDir({}))).kind).toBe('unavailable');
  });
});

describe('isGateCommand', () => {
  test('knows the gate process of this clone by its arguments', () => {
    const command = `bun /x/bin/${gateArgv(['nax'], '/w/acme/app').join(' ')}`;
    expect(isGateCommand(command, '/w/acme/app')).toBe(true);
    expect(isGateCommand(command, '/w/acme/ap')).toBe(false);
    expect(isGateCommand('nax agents run koda-job-phase', '/w/acme/app')).toBe(false);
  });
});

describe('parseGates and long names', () => {
  test('a gate name is cut between characters', () => {
    const name = `g${'\u{1F600}'.repeat(100)}`;
    const verdict = parseGates(0, JSON.stringify({ gates: [{ name, status: 'passed' }] }));
    expect(verdict.kind === 'green' ? verdict.gates[0]?.name.length : 0).toBe(127);
  });
});

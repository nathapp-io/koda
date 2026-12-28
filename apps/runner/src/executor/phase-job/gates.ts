import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { PHASE_RESULT_LIMITS, type PhaseGate } from '@nathapp/fleet-protocol';
import { sanitizeDiagnostic } from '../../diagnostics';
import { clip } from '../../watcher/status-snapshot';

export const GATES_STDOUT_FILE = 'gates.stdout';
export const GATES_STDERR_FILE = 'gates.stderr';
export const GATES_EXIT_FILE = 'gates-exit.json';
/** `nax gates run` bounds each gate itself; this ends a nax that hangs. */
export const GATE_TIMEOUT_MS = 90 * 60_000;

const OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
const REASON_MAX_CHARS = 300;
const STATUSES: readonly string[] = ['passed', 'failed', 'not-run', 'timed-out'];

export type GateVerdict = { kind: 'green' | 'red'; gates: PhaseGate[] } | { kind: 'unavailable'; reason: string };

export interface GateExit {
  /** Null when no daemon saw the process exit. */
  readonly exitCode: number | null;
  readonly timedOut: boolean;
}

/** `--dir` also puts the clone in the arguments, which is how a restarted daemon knows its gate process. */
export function gateArgv(naxCommand: readonly string[], repoDir: string): string[] {
  return [...naxCommand, 'gates', 'run', '--json', '--dir', repoDir];
}

export function isGateCommand(command: string, repoDir: string): boolean {
  return `${command} `.includes(` gates run --json --dir ${repoDir} `);
}

const unavailable = (reason: string): GateVerdict => ({ kind: 'unavailable', reason });

function document(stdout: string): Record<string, unknown> {
  try {
    const value = JSON.parse(stdout) as unknown;
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function gatesOf(value: unknown): PhaseGate[] | null {
  if (!Array.isArray(value)) return null;
  const gates = value.map((entry): PhaseGate | null => {
    const { name, status } = (entry ?? {}) as Record<string, unknown>;
    return typeof name === 'string' && typeof status === 'string' && STATUSES.includes(status) ? { name, status: status as PhaseGate['status'] } : null;
  });
  return gates.every((gate) => gate !== null) ? gates : null;
}

/**
 * What `nax gates run --json` said: exit 0 all passed, exit 2 a gate failed, did not run, timed out or none is
 * configured, exit 1 nax could not answer. Without an exit code the report alone decides.
 */
export function parseGates(exitCode: number | null, stdout: string): GateVerdict {
  if (exitCode !== null && exitCode !== 0 && exitCode !== 1 && exitCode !== 2) return unavailable(`gates exited ${exitCode}`);
  const report = document(stdout);
  if (exitCode === 1) {
    const error = report['error'];
    return unavailable(typeof error === 'string' ? clip(sanitizeDiagnostic(error), REASON_MAX_CHARS) ?? '' : 'gate output unreadable');
  }
  const gates = gatesOf(report['gates']);
  if (gates === null) return unavailable('gate output unreadable');
  if (gates.length === 0) return unavailable('no gates configured');
  const green = exitCode === 0 || (exitCode === null && gates.every((gate) => gate.status === 'passed'));
  return {
    kind: green ? 'green' : 'red',
    gates: gates.slice(0, PHASE_RESULT_LIMITS.maxGates).map(({ name, status }) => ({ name: clip(name, PHASE_RESULT_LIMITS.maxGateNameChars) ?? '', status })),
  };
}

/** The first `max` bytes, or '' for a file that is not there. */
async function readHead(path: string, max: number): Promise<string> {
  try {
    const file = await open(path, 'r');
    try {
      const size = Math.min((await file.stat()).size, max);
      const { bytesRead, buffer } = await file.read(Buffer.alloc(size), 0, size, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await file.close();
    }
  } catch {
    return '';
  }
}

/** The verdict of the gate step whose files are in `jobDir`. */
export async function readGateVerdict(jobDir: string): Promise<GateVerdict> {
  const exit = document(await readHead(join(jobDir, GATES_EXIT_FILE), 1024));
  if (exit['timedOut'] === true) return unavailable('timed out');
  const exitCode = typeof exit['exitCode'] === 'number' ? exit['exitCode'] : null;
  return parseGates(exitCode, await readHead(join(jobDir, GATES_STDOUT_FILE), OUTPUT_MAX_BYTES));
}

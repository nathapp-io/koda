import { truncateFlowText } from '../flows/flow-calls';

/** What a phase's agent says about it (missions design §4). Everything in it is data from the agent. */
export type PhaseReport = { status: 'done' | 'blocked' | 'plan_complete'; summary: string; questions: string[]; unverified: string[] };

export const REPORT_LIMITS = { questions: 10, unverified: 20, chars: 500 } as const;

const STATUSES: readonly unknown[] = ['done', 'blocked', 'plan_complete'];
const FENCE = '```';

const isControl = (code: number): boolean => code < 32 || (code >= 127 && code < 160) || code === 0x2028 || code === 0x2029;
const blankControls = (value: string): string => Array.from(value, (ch) => (isControl(ch.codePointAt(0) ?? 0) ? ' ' : ch)).join('');

/** Agent or person text as one bounded line that any column takes. */
export function agentLine(value: string, max: number): string {
  return truncateFlowText(blankControls(value).replace(/\s+/g, ' ').trim(), max);
}

/** Agent or person text that keeps its lines and tabs, and no other control character. */
export function agentBlock(value: string, max: number): string {
  const lines = value.split(/\r\n|\r|\n|\u2028|\u2029/).map((line) => line.split('\t').map(blankControls).join('\t'));
  return truncateFlowText(lines.join('\n'), max);
}

/** The body of the last fenced block, found from the end: an output cut at its start may hold half a block. */
export function lastFencedBlock(output: string): string | null {
  const lines = output.split('\n').map((line) => line.trim());
  const close = lines.lastIndexOf(FENCE);
  for (let open = close - 1; open >= 0; open -= 1) {
    if (lines[open].startsWith(FENCE)) return lines.slice(open + 1, close).join('\n');
  }
  return null;
}

function listOf(value: unknown, count: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => agentLine(item, REPORT_LIMITS.chars))
    .filter((item) => item !== '')
    .slice(0, count);
}

/** Null when the output has no readable report: the phase then counts as one without progress. */
export function readPhaseReport(output: string): PhaseReport | null {
  const body = lastFencedBlock(output);
  if (body === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const { status, summary, questions, unverified } = parsed as Record<string, unknown>;
  if (!STATUSES.includes(status) || typeof summary !== 'string') return null;
  const line = agentLine(summary, REPORT_LIMITS.chars);
  if (line === '') return null;
  return {
    status: status as PhaseReport['status'],
    summary: line,
    questions: listOf(questions, REPORT_LIMITS.questions),
    unverified: listOf(unverified, REPORT_LIMITS.unverified),
  };
}

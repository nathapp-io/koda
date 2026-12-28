import { AGENT_TASK_MAX_LENGTH } from '../common/agent-jobs';
import type { PhaseGate } from '../common/phase-jobs';
import type { CheckpointFinding, PhaseRecord } from './domain/mission.domain';
import { ANSWER_MAX_CHARS } from './mission-input';
import { agentBlock, agentLine } from './phase-report';

export interface PhaseTaskInput {
  name: string;
  number: number;
  planPath: string;
  /** The last phase that did not fail. */
  previous: PhaseRecord | null;
  previousGates: readonly PhaseGate[];
  /** The protected files `previous` changed, when it was dropped for that. */
  previousViolations?: readonly string[];
  /** Oldest first. */
  answers: readonly { question: string; answer: string }[];
  protectedPaths: readonly string[];
  findings: readonly CheckpointFinding[];
}

const QUESTION_MAX_CHARS = 500;
const ANSWER_MAX_LINES = 100;
const NAMES_MAX = 20;
const NAME_MAX_CHARS = 200;
const NAMES_MAX_TOTAL_CHARS = 2_000;

/** One answer as it stands in a task: the person's text is quoted, so it reads as data. */
export function answerBlock({ question, answer }: { question: string; answer: string }): string {
  const lines = agentBlock(answer, ANSWER_MAX_CHARS).split('\n').map((line) => line.trimEnd()).filter((line) => line !== '');
  // Every quoted line costs its indent, so a very tall answer is folded to keep it sendable.
  const shown = lines.length <= ANSWER_MAX_LINES
    ? lines
    : [...lines.slice(0, ANSWER_MAX_LINES - 1), lines.slice(ANSWER_MAX_LINES - 1).join(' ')];
  return [`- ${agentLine(question, QUESTION_MAX_CHARS)} ->`, ...shown.map((line) => `    > ${line}`)].join('\n');
}

/** File paths and gate names are data: each on a quoted line of its own, as far as the bounds go. */
function quotedNames(values: readonly string[]): string[] {
  const lines: string[] = [];
  let total = 0;
  for (const value of values.slice(0, NAMES_MAX)) {
    const name = agentLine(value, NAME_MAX_CHARS);
    total += name.length;
    if (total > NAMES_MAX_TOTAL_CHARS) break;
    lines.push(`    > ${name}`);
  }
  const rest = values.length - lines.length;
  return rest > 0 ? [...lines, `    > (and ${rest} more)`] : lines;
}

/** A sentence, the names it is about, and what to do. */
function aboutNames(what: string, names: readonly string[], then: string): string[] {
  return names.length === 0 ? [`${what}. ${then}`] : [`${what}:`, ...quotedNames(names), then];
}

function aboutPrevious({ previous, previousGates, previousViolations = [], findings }: PhaseTaskInput): string[] {
  if (previous?.outcome === 'red') {
    const broken = previousGates.filter((gate) => gate.status === 'failed' || gate.status === 'timed-out');
    const named = (broken.length > 0 ? broken : previousGates).map((gate) => gate.name);
    return aboutNames('The gates are red', named, findings.length > 0 ? 'Turn the red gates green first.' : 'Your only task is to make them green.');
  }
  if (previous?.outcome === 'protected_paths') {
    return aboutNames('The last phase was dropped because it changed protected files', previousViolations, 'Do not change them.');
  }
  return [];
}

function aboutFindings(findings: readonly CheckpointFinding[], omitted: number): string[] {
  if (findings.length === 0 && omitted === 0) return [];
  const urgent = findings.filter((finding) => finding.severity !== 'minor');
  const minor = findings.filter((finding) => finding.severity === 'minor');
  const lines = (items: readonly CheckpointFinding[]) => items.map((item) => `    > ${item.severity}: ${agentLine(item.text, 300)}`);
  const result: string[] = [];
  if (urgent.length > 0) result.push('Resolve all blockers and major findings before any other work of the plan. If a finding is wrong, explain why in the phase note.', ...lines(urgent));
  if (minor.length > 0) result.push('Minor findings are optional:', ...lines(minor));
  if (omitted > 0) result.push(`(${omitted} findings are left out to keep this task short.)`);
  return result;
}

function aboutAnswers(blocks: readonly string[], omitted: number): string[] {
  if (blocks.length === 0 && omitted === 0) return [];
  const note = omitted > 0
    ? [`(${omitted} older answers are left out to keep this task short. A later phase gets them.)`]
    : [];
  return ['Answers from a person:', ...blocks, ...note];
}

function compose(input: PhaseTaskInput, blocks: readonly string[], omitted: number, findings: readonly CheckpointFinding[], omittedFindings: number): string {
  const folder = `docs/mission/${input.name}`;
  return [
    `You are building this repository one small step at a time. This is phase ${input.number} of mission "${input.name}".`,
    '',
    `Read \`${input.planPath}\` and, when it exists, \`${folder}/ledger.md\`.`,
    'Dependencies are not installed in this checkout. Install them before you run anything.',
    ...aboutPrevious({ ...input, findings }),
    ...aboutFindings(findings, omittedFindings),
    ...aboutAnswers(blocks, omitted),
    'Otherwise take the next smallest useful step of the plan. Take open findings in the ledger first.',
    '',
    'Then:',
    '1. Build it, with tests, and run them.',
    `2. Write \`${folder}/phase-${input.number}.md\`: what changed, the evidence that it works, decisions you made, what you could not verify.`,
    '3. Add one line for this phase to the ledger, and the answers above if there are any.',
    '4. Commit everything. Do not push.',
    '',
    `Never change: ${input.protectedPaths.join(', ')}.`,
    'Do not weaken, skip or delete a test to make a gate pass.',
    "If you need a person's decision, ask in the result and go on with other work of the plan. Nobody can answer you while you run.",
    '',
    'End with exactly one fenced json block:',
    '{"status":"done | blocked | plan_complete","summary":"one sentence","questions":[],"unverified":[]}',
  ].join('\n');
}

/** The task, and how many of the oldest answers did not fit under the task limit. */
export function composePhaseTask(input: PhaseTaskInput): { task: string; omitted: number } {
  const blocks = input.answers.map(answerBlock);
  const priority = { blocker: 0, major: 1, minor: 2 } as const;
  const ordered = input.findings.map((finding, index) => ({ finding, index }))
    .sort((a, b) => priority[a.finding.severity] - priority[b.finding.severity] || a.index - b.index)
    .map(({ finding }) => finding);
  const listed = ordered.slice(0, 20);
  let omitted = 0;
  let omittedFindings = ordered.length - listed.length;
  let task = compose(input, blocks, omitted, listed, omittedFindings);
  while (task.length >= AGENT_TASK_MAX_LENGTH && omitted < blocks.length) {
    omitted += 1;
    task = compose(input, blocks.slice(omitted), omitted, listed, omittedFindings);
  }
  let includedFindings = listed.length;
  while (task.length >= AGENT_TASK_MAX_LENGTH && includedFindings > 0) {
    includedFindings -= 1;
    omittedFindings += 1;
    task = compose(input, blocks.slice(omitted), omitted, listed.slice(0, includedFindings), omittedFindings);
  }
  return { task, omitted };
}

export function buildPhaseTask(input: PhaseTaskInput): string {
  return composePhaseTask(input).task;
}

import { AGENT_TASK_MAX_LENGTH } from '../common/agent-jobs';
import type { PhaseGate } from '../common/phase-jobs';
import type { PhaseRecord } from './domain/mission.domain';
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
}

const QUESTION_MAX_CHARS = 500;
const ANSWER_MAX_LINES = 100;
const GATES_MAX_CHARS = 1_000;
const VIOLATIONS_MAX_CHARS = 2_000;

/** One answer as it stands in a task: the person's text is quoted, so it reads as data. */
export function answerBlock({ question, answer }: { question: string; answer: string }): string {
  const lines = agentBlock(answer, ANSWER_MAX_CHARS).split('\n').map((line) => line.trimEnd()).filter((line) => line !== '');
  // Every quoted line costs its indent, so a very tall answer is folded to keep it sendable.
  const shown = lines.length <= ANSWER_MAX_LINES
    ? lines
    : [...lines.slice(0, ANSWER_MAX_LINES - 1), lines.slice(ANSWER_MAX_LINES - 1).join(' ')];
  return [`- ${agentLine(question, QUESTION_MAX_CHARS)} ->`, ...shown.map((line) => `    > ${line}`)].join('\n');
}

/** As many names as fit in `max` characters, then how many are left. */
function nameList(values: readonly string[], max: number): string {
  const names = values.map((value) => agentLine(value, max));
  let count = names.length;
  while (count > 1 && names.slice(0, count).join(', ').length > max) count -= 1;
  const rest = names.length - count;
  return `${names.slice(0, count).join(', ')}${rest > 0 ? ` and ${rest} more` : ''}`;
}

function aboutPrevious({ previous, previousGates, previousViolations = [] }: PhaseTaskInput): string[] {
  if (previous?.outcome === 'red') {
    const broken = previousGates.filter((gate) => gate.status === 'failed' || gate.status === 'timed-out');
    const named = (broken.length > 0 ? broken : previousGates).map((gate) => gate.name);
    const names = named.length > 0 ? nameList(named, GATES_MAX_CHARS) : 'not named';
    return [`The gates are red: ${names}. Your only task is to make them green.`];
  }
  if (previous?.outcome === 'protected_paths') {
    const paths = nameList(previousViolations, VIOLATIONS_MAX_CHARS);
    return [`The last phase was dropped because it changed protected files: ${paths}. Do not change them.`];
  }
  return [];
}

function aboutAnswers(blocks: readonly string[], omitted: number): string[] {
  if (blocks.length === 0 && omitted === 0) return [];
  const note = omitted > 0
    ? [`(${omitted} older answers are left out to keep this task short. A later phase gets them.)`]
    : [];
  return ['Answers from a person:', ...blocks, ...note];
}

function compose(input: PhaseTaskInput, blocks: readonly string[], omitted: number): string {
  const folder = `docs/mission/${input.name}`;
  return [
    `You are building this repository one small step at a time. This is phase ${input.number} of mission "${input.name}".`,
    '',
    `Read \`${input.planPath}\` and, when it exists, \`${folder}/ledger.md\`.`,
    'Dependencies are not installed in this checkout. Install them before you run anything.',
    ...aboutPrevious(input),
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
  let omitted = 0;
  let task = compose(input, blocks, omitted);
  while (task.length >= AGENT_TASK_MAX_LENGTH && omitted < blocks.length) {
    omitted += 1;
    task = compose(input, blocks.slice(omitted), omitted);
  }
  return { task, omitted };
}

export function buildPhaseTask(input: PhaseTaskInput): string {
  return composePhaseTask(input).task;
}

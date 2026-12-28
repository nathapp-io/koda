import type { FleetJobDto, MissionCheckpointDto, MissionDetailDto, MissionItemDto, MissionPhaseDto } from '../generated';
import { escapeControls } from './fleet-job-logs';

const COMMIT_CHARS = 12;
/** The states in which an answer is still read by a later phase. */
const LIVE_STATES: readonly string[] = ['PENDING', 'RUNNING', 'PAUSED'];

/** Text of an agent, a person or a runner: its lines stay, and no other control character reaches the terminal. */
function safeLines(text: string): string[] {
  return text.replace(/\r\n/g, '\n').split('\n').map(escapeControls);
}

/** Where a person approves a pending mission. */
export function approvalLines(slug: string, requestId: string | null | undefined): string[] {
  if (!requestId) return [];
  return [
    `It waits for a person's approval (request ${requestId}); no phase runs before that.`,
    `Approve on the web at /${slug}/approvals, or: koda approval show ${requestId}, then koda approval approve ${requestId}`,
  ];
}

function headerLines(slug: string, m: MissionDetailDto, repo: string): string[] {
  return [
    `Mission ${m.id}: ${escapeControls(m.name)} on ${escapeControls(repo)}`,
    `State: ${m.state}`,
    ...(m.stopReason ? [`${m.state === 'PAUSED' ? 'Pause' : 'Stop'} reason: ${escapeControls(m.stopReason)}`] : []),
    ...(m.stopDetail ? [`Detail: ${escapeControls(m.stopDetail)}`] : []),
    ...(m.state === 'PENDING' ? approvalLines(slug, m.approvalRequestId) : []),
    `Branch: ${escapeControls(m.branch)}`,
    `Plan: ${escapeControls(m.planPath)}; model ${escapeControls(m.model)}; review model ${escapeControls(m.reviewModel ?? 'none')}`,
    ...(m.mergeAllowed ? ['Merge: koda merges clean checkpoints with green CI'] : []),
    `Spent: $${m.spentUsd} of $${m.costCapUsd}; at most ${m.maxPhases} phases of ${m.minutesPerPhase} minutes`,
  ];
}

function checkpointLines(checkpoints: readonly MissionCheckpointDto[]): string[] {
  if (checkpoints.length === 0) return [];
  return ['', 'Checkpoints', ...checkpoints.flatMap((checkpoint) => {
    const review = checkpoint.reviewed ? 'done' : `attempt ${checkpoint.reviewAttempt}`;
    const ci = checkpoint.ciState ? escapeControls(checkpoint.ciState) : '-';
    const pr = checkpoint.prUrl ? escapeControls(checkpoint.prUrl) : '-';
    const lines = [`  ${checkpoint.number}  phase ${checkpoint.phaseNumber}  ${escapeControls(checkpoint.outcome ?? 'open')}  review ${review}  CI ${ci}  ${pr}`];
    if (checkpoint.mergeOutcome === 'merged') {
      lines.push(`      merged${checkpoint.mergeSha ? ` as ${escapeControls(checkpoint.mergeSha.slice(0, COMMIT_CHARS))}` : ''}`);
    }
    if (checkpoint.detail) {
      const detail = escapeControls(checkpoint.detail);
      lines.push(checkpoint.mergeOutcome === 'blocked' ? `      not merged: ${detail}` : `      ${detail}`);
    }
    for (const raw of checkpoint.findings) {
      const finding = raw as { severity?: unknown; source?: unknown; text?: unknown };
      if (typeof finding.text !== 'string') continue;
      lines.push(`      ${escapeControls(String(finding.severity ?? ''))} (${escapeControls(String(finding.source ?? ''))}): ${escapeControls(finding.text)}`);
    }
    return lines;
  })];
}

function phaseLines(p: MissionPhaseDto): string[] {
  const commit = p.headSha ? p.headSha.slice(0, COMMIT_CHARS) : 'no commit';
  return [
    `  ${p.number}.${p.attempt}  ${p.outcome ?? 'open'}  ${p.status ?? (p.outcome ? 'no report' : '-')}  ${escapeControls(commit)}`,
    ...(p.summary ? [`       ${escapeControls(p.summary)}`] : []),
  ];
}

/** What the phase without an outcome is doing; `job` is null when it could not be read. */
function openPhaseLines(p: MissionPhaseDto | undefined, job: FleetJobDto | null): string[] {
  if (!p || p.outcome) return [];
  const phase = `Phase ${p.number} attempt ${p.attempt}`;
  if (!p.jobId) return [`${phase}: claimed, no job yet`];
  if (!job) return [`${phase}: job ${p.jobId} could not be read (koda fleet job show ${p.jobId})`];
  if (job.state !== 'QUEUED') return [`${phase}: job ${job.id} is ${job.state}`];
  return [
    `${phase}: job ${job.id} is queued, not placed on a runner yet. Reason: ${escapeControls(job.stateReason ?? 'none given')}`,
    "A job that waits too long is listed by koda fleet status, with each runner's reason.",
  ];
}

function itemLines(item: MissionItemDto, phases: ReadonlyMap<string, number>): string[] {
  const [first = '', ...rest] = safeLines(item.text);
  return [`  ${item.id} (phase ${phases.get(item.phaseId) ?? '?'}): ${first}`, ...rest.map((line) => `      ${line}`)];
}

function openItemLines(m: MissionDetailDto): string[] {
  const phases = new Map(m.phases.map((p) => [p.id, p.number]));
  const open = m.items.filter((item) => !item.answer);
  const section = (title: string, kind: MissionItemDto['kind']): string[] => {
    const items = open.filter((item) => item.kind === kind);
    return items.length === 0 ? [] : ['', title, ...items.flatMap((item) => itemLines(item, phases))];
  };
  const hint = open.length > 0 && LIVE_STATES.includes(m.state)
    ? ['', `Answer with: koda fleet mission answer ${m.id} <itemId> --text "..."`]
    : [];
  return [...section('Open questions', 'question'), ...section('Needs a person', 'needs_person'), ...hint];
}

/** Nothing resumes by itself, so this stays after the last answer. */
function resumeLines(m: MissionDetailDto): string[] {
  if (m.state !== 'PAUSED' || m.stopReason !== 'waiting_for_answers') return [];
  const open = m.items.some((item) => item.kind === 'question' && !item.answer);
  return [`${open ? 'Once every question is answered, go' : 'Go'} on with: koda fleet mission resume ${m.id}`];
}

function unverifiedLines(phases: readonly MissionPhaseDto[]): string[] {
  const lines = phases.flatMap((p) => p.unverified.map((text) => `  phase ${p.number}: ${escapeControls(text)}`));
  return lines.length === 0 ? [] : ['', 'Not verified', ...lines];
}

/** `koda fleet mission show` without `--json`: what a person needs when there is no web page. */
export function printMission(slug: string, m: MissionDetailDto, repo: string, job: FleetJobDto | null): void {
  const lines = [
    ...headerLines(slug, m, repo),
    '',
    m.phases.length === 0 ? 'No phase yet' : 'Phases (number.attempt, outcome, report, commit)',
    ...m.phases.flatMap(phaseLines),
    ...checkpointLines(m.checkpoints),
    ...openPhaseLines(m.phases.at(-1), job),
    ...openItemLines(m),
    ...resumeLines(m),
    ...unverifiedLines(m.phases),
  ];
  for (const line of lines) console.log(line);
}

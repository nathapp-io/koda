import type { CheckpointRecord, MissionRecord } from './domain/mission.domain';
import { agentLine } from './phase-report';

export const CHECKPOINT_COMMENT_MAX_CHARS = 60_000;

export function checkpointMarker(checkpointId: string): string {
  return `<!-- koda-mission-checkpoint:${checkpointId} -->`;
}

export function codeSpan(text: string): string {
  const line = agentLine(text, 300) || '(no text)';
  const longest = [...line.matchAll(/`+/g)].reduce((max, run) => Math.max(max, run[0].length), 0);
  const delimiter = '`'.repeat(longest + 1);
  const padding = line.startsWith('`') || line.endsWith('`') ? ' ' : '';
  return `${delimiter}${padding}${line}${padding}${delimiter}`;
}

export function checkpointComment(mission: Pick<MissionRecord, 'name'>, checkpoint: CheckpointRecord): string {
  const lines = [
    checkpointMarker(checkpoint.id),
    `**koda checkpoint ${checkpoint.number}: ${checkpoint.outcome ?? 'in progress'}**`,
    '',
    `- Mission ${codeSpan(mission.name)}, up to phase ${checkpoint.phaseNumber}`,
  ];
  if (checkpoint.headSha !== null) lines.push(`- Reviewed commit ${codeSpan(checkpoint.headSha)}`);
  if (checkpoint.ciState !== null) lines.push(`- CI: ${checkpoint.ciState}`);
  if (checkpoint.mergeOutcome === 'merged') lines.push(checkpoint.mergeSha ? `- Merged as ${codeSpan(checkpoint.mergeSha)}` : '- Merged');
  if (checkpoint.mergeOutcome === 'blocked') lines.push(`- Not merged: ${codeSpan(checkpoint.detail ?? '')}`);
  lines.push('', 'Findings:');

  const ordered = [...checkpoint.findings].sort((a, b) => ['blocker', 'major', 'minor'].indexOf(a.severity) - ['blocker', 'major', 'minor'].indexOf(b.severity));
  if (!ordered.length) lines.push('', 'No findings.');
  else {
    const accepted: string[] = [];
    for (let index = 0; index < ordered.length; index += 1) {
      const finding = ordered[index];
      const line = `- **${finding.severity}** (${finding.source}): ${codeSpan(finding.text)}`;
      const omitted = ordered.length - index - 1;
      const footer = omitted ? `${omitted} more findings are on the mission's page in koda.` : '';
      if ([...lines, line, ...(footer ? ['', footer] : [])].join('\n').length > CHECKPOINT_COMMENT_MAX_CHARS) {
        const count = ordered.length - accepted.length;
        lines.push('', `${count} more findings are on the mission's page in koda.`);
        break;
      }
      accepted.push(line);
      lines.push(line);
    }
  }
  return lines.join('\n');
}

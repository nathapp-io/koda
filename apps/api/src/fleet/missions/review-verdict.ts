import type { CheckpointFinding, GateChange } from './domain/mission.domain';
import { agentLine, lastFencedBlock } from './phase-report';

const severities = ['blocker', 'major', 'minor'] as const;
type ReviewSeverity = (typeof severities)[number];

/** Reads the reviewer's final JSON block, rejecting incomplete coverage or malformed findings. */
export function readReviewVerdict(output: string, changes: readonly GateChange[]): CheckpointFinding[] | null {
  const body = lastFencedBlock(output);
  if (body === null) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return null; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.rulings) || !Array.isArray(record.findings)) return null;

  const rulings = new Map<string, 'justified' | 'weakening'>();
  for (const value of record.rulings) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const ruling = value as Record<string, unknown>;
    if (typeof ruling.id !== 'string') continue;
    if (ruling.verdict !== 'justified' && ruling.verdict !== 'weakening') continue;
    if (ruling.verdict === 'weakening' || !rulings.has(ruling.id)) rulings.set(ruling.id, ruling.verdict);
  }
  for (const change of changes) if (!rulings.has(change.id)) return null;

  const findings: CheckpointFinding[] = [];
  for (const change of changes) {
    if (rulings.get(change.id) === 'weakening') {
      findings.push({ severity: 'major', source: 'ruling', text: agentLine(`${change.kind}: ${change.path ?? ''}`.replace(/: $/, ''), 300) });
    }
  }
  const reviewFindings: { severity: ReviewSeverity; finding: CheckpointFinding }[] = [];
  for (const value of record.findings) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const item = value as Record<string, unknown>;
    if (typeof item.summary !== 'string' || !severities.includes(item.severity as ReviewSeverity)) return null;
    const path = typeof item.path === 'string' && item.path !== '' ? `${item.path}: ` : '';
    const text = agentLine(`${path}${item.summary}`, 300);
    reviewFindings.push({ severity: item.severity as ReviewSeverity, finding: { severity: item.severity as ReviewSeverity, source: 'review', text } });
  }
  const rank = { blocker: 0, major: 1, minor: 2 };
  reviewFindings.sort((a, b) => rank[a.severity] - rank[b.severity]);
  findings.push(...reviewFindings.slice(0, 30).map(({ finding }) => finding));
  return findings;
}

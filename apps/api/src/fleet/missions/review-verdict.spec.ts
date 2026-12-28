import type { GateChange } from './domain/mission.domain';
import { readReviewVerdict } from './review-verdict';

const changes: GateChange[] = [{ id: 'C1', kind: 'deleted_test', path: 'src/a.ts' }];
const verdict = (value: unknown) => `Review complete\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

describe('readReviewVerdict', () => {
  it('AC-1 returns null without a fenced block', () => expect(readReviewVerdict('{"rulings":[],"findings":[]}', changes)).toBeNull());
  it('AC-2 returns null when a change has no ruling', () => expect(readReviewVerdict(verdict({ rulings: [], findings: [] }), changes)).toBeNull());
  it('AC-3 rejects critical findings', () => expect(readReviewVerdict(verdict({ rulings: [{ id: 'C1', verdict: 'justified' }], findings: [{ severity: 'critical', summary: 'x' }] }), changes)).toBeNull());
  it('rejects a non-object finding entry without a summary', () => expect(readReviewVerdict(verdict({ rulings: [{ id: 'C1', verdict: 'justified' }], findings: [null] }), changes)).toBeNull());
  it('AC-4 returns no findings for justified changes', () => expect(readReviewVerdict(verdict({ rulings: [{ id: 'C1', verdict: 'justified' }], findings: [] }), changes)).toEqual([]));
  it('AC-5 creates a major ruling finding naming kind and path', () => expect(readReviewVerdict(verdict({ rulings: [{ id: 'C1', verdict: 'weakening' }], findings: [] }), changes)).toEqual([{ severity: 'major', source: 'ruling', text: expect.stringContaining('deleted_test') }]));
  it('AC-6 weakening wins when an id has both rulings', () => expect(readReviewVerdict(verdict({ rulings: [{ id: 'C1', verdict: 'justified' }, { id: 'C1', verdict: 'weakening' }], findings: [] }), changes)?.[0].source).toBe('ruling'));
  it('AC-7 ignores unknown ids', () => expect(readReviewVerdict(verdict({ rulings: [{ id: 'other', verdict: 'weakening' }, { id: 'C1', verdict: 'justified' }], findings: [] }), changes)).toEqual([]));
  it('AC-8 includes the path in review finding text', () => expect(readReviewVerdict(verdict({ rulings: [{ id: 'C1', verdict: 'justified' }], findings: [{ severity: 'major', path: 'src/a.ts', summary: 'bad' }] }), changes)?.[0].text).toBe('src/a.ts: bad'));
  it('AC-9 keeps blockers even after 30 minor findings', () => {
    const findings = [...Array.from({ length: 30 }, (_, i) => ({ severity: 'minor', summary: `m${i}` })), { severity: 'blocker', summary: 'block' }];
    const result = readReviewVerdict(verdict({ rulings: [{ id: 'C1', verdict: 'justified' }], findings }), changes);
    expect(result).toHaveLength(30);
    expect(result?.[0]).toMatchObject({ severity: 'blocker', text: 'block' });
  });
});

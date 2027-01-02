import { LEFTOVER_ITEMS_MAX, LEFTOVER_SETTLE_SEC, leftoverItems } from './attention-leftovers';
import type { JobLeftover } from './dashboard.types';

const FINISHED_AT = new Date('2026-10-05T11:00:00.000Z');

/** One finished job whose leftover processes a runner reported. */
const entry = (over: Partial<JobLeftover> = {}): JobLeftover => ({
  runnerId: 'r1',
  runnerName: 'wk-mac',
  jobId: 'j1',
  feature: 'add-auth',
  projectId: 'p1',
  projectSlug: 'web',
  processes: 3,
  programs: ['bun', 'node'],
  finishedAt: FINISHED_AT,
  ...over,
});

describe('leftoverItems (operator-leftovers US-010)', () => {
  it('AC-8: answers exactly the item of the design for one entry', () => {
    expect(leftoverItems([entry()])).toEqual([{
      key: 'job_leftover:r1:j1',
      kind: 'job_leftover',
      severity: 'warning',
      subjectType: 'job',
      subjectId: 'j1',
      subjectName: 'add-auth',
      projectSlug: 'web',
      since: FINISHED_AT.toISOString(),
      runnerId: 'r1',
      runnerName: 'wk-mac',
      leftover: { processes: 3, programs: ['bun', 'node'] },
    }]);
  });

  it('answers one item per entry in the order it was given them, and nothing for none', () => {
    expect(leftoverItems([])).toEqual([]);
    const items = leftoverItems([
      entry({ runnerId: 'r1', jobId: 'j1' }),
      entry({ runnerId: 'r2', jobId: 'j2' }),
      entry({ runnerId: 'r1', jobId: 'j3' }),
    ]);
    expect(items.map((item) => item.key)).toEqual([
      'job_leftover:r1:j1', 'job_leftover:r2:j2', 'job_leftover:r1:j3',
    ]);
  });

  it('carries the limits of the check: 200 entries and a 120 second settle', () => {
    expect(LEFTOVER_ITEMS_MAX).toBe(200);
    expect(LEFTOVER_SETTLE_SEC).toBe(120);
  });
});

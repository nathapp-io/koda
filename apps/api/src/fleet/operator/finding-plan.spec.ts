import type { AttentionItem } from '../dashboard/dashboard.types';
import { planFindings } from './finding-plan';

const item = (key: string, over: Partial<AttentionItem> = {}): AttentionItem => ({
  key,
  kind: 'runner_unhealthy',
  severity: 'warning',
  subjectType: 'runner',
  subjectId: key.slice(key.indexOf(':') + 1),
  subjectName: 'runner-1',
  projectSlug: null,
  since: null,
  ...over,
});

describe('planFindings', () => {
  it('AC-1: answers both items of the check in seen, and counts the one with no open finding as opened', () => {
    const known = item('runner_unhealthy:r1');
    const fresh = item('runner_unhealthy:r2', { subjectId: 'r2', subjectName: 'runner-2' });

    const plan = planFindings({
      checkId: 'runner_unhealthy',
      items: [known, fresh],
      open: [{ id: 'finding-1', key: 'runner_unhealthy:r1' }],
      partial: false,
    });

    expect(plan.seen).toEqual([known, fresh]);
    expect(plan.opened).toBe(1);
    expect(plan.close).toEqual([]);
  });

  it('AC-2: answers in close the id of an open finding whose key no item has', () => {
    const live = item('runner_unhealthy:r1');

    const plan = planFindings({
      checkId: 'runner_unhealthy',
      items: [live],
      open: [
        { id: 'finding-1', key: 'runner_unhealthy:r1' },
        { id: 'finding-gone', key: 'runner_unhealthy:r9' },
      ],
      partial: false,
    });

    expect(plan.close).toEqual(['finding-gone']);
    expect(plan.opened).toBe(0);
    expect(plan.seen).toEqual([live]);
  });

  it('AC-3: closes nothing for a partial check, with the same input', () => {
    const live = item('runner_unhealthy:r1');

    const plan = planFindings({
      checkId: 'runner_unhealthy',
      items: [live],
      open: [
        { id: 'finding-1', key: 'runner_unhealthy:r1' },
        { id: 'finding-gone', key: 'runner_unhealthy:r9' },
      ],
      partial: true,
    });

    expect(plan.close).toEqual([]);
    expect(plan.seen).toEqual([live]);
    expect(plan.opened).toBe(0);
  });

  it('AC-4: leaves items of another kind out of seen', () => {
    const mine = item('runner_unhealthy:r1');
    const other = item('job_silent:j1', { kind: 'job_silent', subjectType: 'job', subjectId: 'j1', subjectName: 'job-1' });

    const plan = planFindings({
      checkId: 'runner_unhealthy',
      items: [mine, other],
      open: [],
      partial: false,
    });

    expect(plan.seen).toEqual([mine]);
    expect(plan.opened).toBe(1);
  });
});

import { classifyCiRun, type CiRunJob } from './ci-run.domain';

/** The note GitHub leaves on a job that hit its own time limit. */
const TIMEOUT_NOTE = 'The job has exceeded the maximum execution time of 10m0s';
/** The note GitHub leaves on a job a newer push replaced. */
const REPLACED_NOTE = 'Canceling since a higher priority waiting request for ci-1 exists';
/** The note GitHub leaves on a run a person stopped. */
const CANCELED_NOTE = 'The run was canceled by @sam.';

const T0 = new Date('2027-03-02T12:00:00.000Z');
const minutes = (n: number): Date => new Date(T0.getTime() + n * 60_000);

const job = (over: Partial<CiRunJob> = {}): CiRunJob => ({
  name: 'test',
  conclusion: 'cancelled',
  startedAt: minutes(0),
  completedAt: minutes(10),
  notes: [],
  ...over,
});

describe('classifyCiRun', () => {
  it('AC-1: lists a cancelled job with the time-limit note as timed out, with blockedBy null', () => {
    const jobs = [job({ name: 'test', conclusion: 'cancelled', notes: [TIMEOUT_NOTE] })];

    expect(classifyCiRun(jobs)).toEqual({ timedOutJobs: ['test'], blockedBy: null });
  });

  it('AC-2: lists a job whose conclusion is timed_out and that has no note as timed out', () => {
    const jobs = [job({ name: 'build', conclusion: 'timed_out', notes: [] })];

    expect(classifyCiRun(jobs)).toEqual({ timedOutJobs: ['build'], blockedBy: null });
  });

  it('AC-3: answers an empty list for a cancelled job that a newer push replaced', () => {
    const jobs = [job({ name: 'test', conclusion: 'cancelled', notes: [REPLACED_NOTE] })];

    expect(classifyCiRun(jobs)).toEqual({ timedOutJobs: [], blockedBy: null });
  });

  it('AC-4: answers blockedBy null when a failure job started after the last timed-out job ended', () => {
    const jobs = [
      job({ name: 'test', conclusion: 'timed_out', startedAt: minutes(0), completedAt: minutes(10) }),
      job({ name: 'report', conclusion: 'failure', startedAt: minutes(11), completedAt: minutes(12) }),
    ];

    expect(classifyCiRun(jobs)).toEqual({ timedOutJobs: ['test'], blockedBy: null });
  });

  it('AC-5: answers blockedBy failure when a failure job started after the first and before the last timeout ended', () => {
    const jobs = [
      job({ name: 'test', conclusion: 'timed_out', startedAt: minutes(0), completedAt: minutes(10) }),
      job({ name: 'lint', conclusion: 'timed_out', startedAt: minutes(0), completedAt: minutes(20) }),
      job({ name: 'e2e', conclusion: 'failure', startedAt: minutes(15), completedAt: minutes(18) }),
    ];

    expect(classifyCiRun(jobs)).toEqual({ timedOutJobs: ['test', 'lint'], blockedBy: 'failure' });
  });

  it('AC-6: answers blockedBy failure for a timed-out job beside a failure job without a start time', () => {
    const jobs = [
      job({ name: 'test', conclusion: 'timed_out', startedAt: minutes(0), completedAt: minutes(10) }),
      job({ name: 'prepare', conclusion: 'failure', startedAt: null, completedAt: minutes(11) }),
    ];

    expect(classifyCiRun(jobs)).toEqual({ timedOutJobs: ['test'], blockedBy: 'failure' });
  });

  it('AC-7: answers blockedBy cancelled for a timed-out job, a job that failed by itself and a run a person stopped', () => {
    const jobs = [
      job({ name: 'test', conclusion: 'timed_out', startedAt: minutes(0), completedAt: minutes(10) }),
      job({ name: 'e2e', conclusion: 'failure', startedAt: minutes(9), completedAt: minutes(10) }),
      job({ name: 'deploy', conclusion: 'cancelled', startedAt: minutes(1), completedAt: minutes(2), notes: [CANCELED_NOTE] }),
    ];

    expect(classifyCiRun(jobs)).toEqual({ timedOutJobs: ['test'], blockedBy: 'cancelled' });
  });

  it('answers an empty list and null for a run without a timed-out job', () => {
    const jobs = [
      job({ name: 'build', conclusion: 'success', notes: [] }),
      job({ name: 'test', conclusion: 'failure', startedAt: minutes(0), completedAt: minutes(4) }),
      job({ name: 'skip', conclusion: null, startedAt: null, completedAt: null }),
    ];

    expect(classifyCiRun(jobs)).toEqual({ timedOutJobs: [], blockedBy: null });
  });

  it('answers an empty list and null for no jobs at all', () => {
    expect(classifyCiRun([])).toEqual({ timedOutJobs: [], blockedBy: null });
  });

  it('does not read a cancelled job as timed out when the time-limit text is not the start of a note', () => {
    const jobs = [job({ notes: [`Canceling: ${TIMEOUT_NOTE}`] })];

    expect(classifyCiRun(jobs)).toEqual({ timedOutJobs: [], blockedBy: null });
  });

  it('lists every timed-out job in the order the jobs came, and a passed job is none of them', () => {
    const jobs = [
      job({ name: 'build', conclusion: 'success', notes: [] }),
      job({ name: 'test', conclusion: 'cancelled', notes: [TIMEOUT_NOTE] }),
      job({ name: 'lint', conclusion: 'timed_out', notes: [] }),
    ];

    expect(classifyCiRun(jobs)).toEqual({ timedOutJobs: ['test', 'lint'], blockedBy: null });
  });

  it('answers blockedBy null when the cancelled-by-person note belongs to a run without a timed-out job', () => {
    // Rule 2 comes before rule 3: no timed-out job, nothing to report.
    const jobs = [
      job({ name: 'test', conclusion: 'failure', startedAt: minutes(0), completedAt: minutes(1) }),
      job({ name: 'e2e', conclusion: 'cancelled', notes: [CANCELED_NOTE] }),
    ];

    expect(classifyCiRun(jobs)).toEqual({ timedOutJobs: [], blockedBy: null });
  });

  it('answers blockedBy null when the only failure job started late and a timed-out job has no end time', () => {
    // Nothing says when the run stopped, so no failure job can be shown to have started before it.
    const jobs = [
      job({ name: 'test', conclusion: 'timed_out', startedAt: minutes(0), completedAt: null }),
      job({ name: 'e2e', conclusion: 'failure', startedAt: minutes(20), completedAt: minutes(21) }),
    ];

    expect(classifyCiRun(jobs)).toEqual({ timedOutJobs: ['test'], blockedBy: null });
  });
});

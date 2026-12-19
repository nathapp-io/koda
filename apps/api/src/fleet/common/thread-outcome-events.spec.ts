import {
  FLEET_THREAD_OUTCOME,
  THREAD_WAKE_TEXT,
  jobThreadNote,
  noteData,
  parseThreadOutcomePayload,
  type ThreadOutcomeJob,
  type ThreadOutcomePayload,
} from './thread-outcome-events';

/**
 * thread-pipeline-awareness US-003: the pure contract of `fleet_thread_outcome` — the job note text the producer
 * builds at enqueue time, the payload parser the subscriber reads, and the fixed wake text. No Nest, no database.
 */

const REPO = { owner: 'acme', name: 'app' };

/** A FAILED RUN job, as the note builder reads it. */
const FAILED_JOB: ThreadOutcomeJob = {
  id: 'j1', command: 'RUN', feature: 'f', state: 'FAILED', stateReason: 'checkout: no prd.json at ref',
  costSpentUsd: '0', resultPrUrl: null, repoId: 'r1',
};

/** The payload the producers enqueue, as `parseThreadOutcomePayload` accepts it. */
const PAYLOAD: ThreadOutcomePayload = {
  eventId: 'j1:0:thread',
  threadId: 't1',
  projectId: 'p1',
  note: 'Job j1 (RUN f in acme/app) ended FAILED. Cost $0.',
  wake: true,
  requester: { type: 'USER', id: 'u1' },
};

describe('noteData (A-L3)', () => {
  it('AC-1: quotes text and replaces a newline with one space', () => {
    expect(noteData('line one\nline two')).toBe('"line one line two"');
  });

  it('AC-2: replaces a run of carriage returns and newlines with one space', () => {
    expect(noteData('a\r\n\r\nb')).toBe('"a b"');
  });

  it('AC-3: replaces Unicode line separators and control characters', () => {
    expect(noteData('a\u2028b\u000bc')).toBe('"a b c"');
  });

  it('AC-4: JSON-escapes quotes inside the string', () => {
    expect(noteData('say "hi"')).toBe('"say \\\"hi\\\""');
  });
});

describe('jobThreadNote (US-003)', () => {
  it('AC-5: names the job, its command and feature, the repo, the state, the quoted reason and the cost', () => {
    expect(jobThreadNote(FAILED_JOB, REPO)).toBe(
      'Job j1 (RUN f in acme/app) ended FAILED, reason "checkout: no prd.json at ref". Cost $0.',
    );
  });

  it('AC-6: truncates before replacing the newline and quoting the reason', () => {
    const reason = `${'x'.repeat(9)}\n${'y'.repeat(291)}`;

    expect(jobThreadNote({ ...FAILED_JOB, stateReason: reason }, REPO)).toBe(
      `Job j1 (RUN f in acme/app) ended FAILED, reason "${'x'.repeat(9)} ${'y'.repeat(290)}…". Cost $0.`,
    );
  });

  it('AC-7: keeps the note unchanged when the reason is empty', () => {
    expect(jobThreadNote({ ...FAILED_JOB, stateReason: '' }, REPO))
      .toBe('Job j1 (RUN f in acme/app) ended FAILED. Cost $0.');
  });

  it('AC-2: a COMPLETED job without a reason ends with its cost and the pull request link', () => {
    const note = jobThreadNote(
      { ...FAILED_JOB, state: 'COMPLETED', stateReason: null, resultPrUrl: 'https://github.com/acme/app/pull/7' },
      REPO,
    );

    expect(note).toBe('Job j1 (RUN f in acme/app) ended COMPLETED. Cost $0. PR: https://github.com/acme/app/pull/7');
    expect(note.endsWith('. PR: https://github.com/acme/app/pull/7')).toBe(true);
  });

  it('AC-3: cuts a reason longer than 300 characters to its first 300 and an ellipsis', () => {
    const reason = 'x'.repeat(300) + 'tail';

    const note = jobThreadNote({ ...FAILED_JOB, stateReason: reason }, REPO);

    expect(note).toBe(`Job j1 (RUN f in acme/app) ended FAILED, reason "${'x'.repeat(300)}…". Cost $0.`);
    expect(note).not.toContain('tail');
  });

  it('keeps a reason of exactly 300 characters whole', () => {
    const reason = 'y'.repeat(300);

    expect(jobThreadNote({ ...FAILED_JOB, stateReason: reason }, REPO)).toBe(
      `Job j1 (RUN f in acme/app) ended FAILED, reason "${reason}". Cost $0.`,
    );
  });

  it('falls back to the repo id when the repository row is gone', () => {
    expect(jobThreadNote(FAILED_JOB, null)).toBe(
      'Job j1 (RUN f in r1) ended FAILED, reason "checkout: no prd.json at ref". Cost $0.',
    );
  });

  it('carries this attempt\'s cost, not a carried total', () => {
    expect(jobThreadNote({ ...FAILED_JOB, costSpentUsd: '1.2500' }, REPO)).toBe(
      'Job j1 (RUN f in acme/app) ended FAILED, reason "checkout: no prd.json at ref". Cost $1.2500.',
    );
  });
});

describe('parseThreadOutcomePayload (US-003)', () => {
  it('AC-4: returns the payload unchanged for a valid object', () => {
    expect(parseThreadOutcomePayload(PAYLOAD)).toEqual(PAYLOAD);
  });

  it('accepts an AGENT requester and a non-waking note', () => {
    const agent: ThreadOutcomePayload = { ...PAYLOAD, wake: false, requester: { type: 'AGENT', id: 'a1' } };

    expect(parseThreadOutcomePayload(agent)).toEqual(agent);
  });

  it('AC-5: returns null for an object missing eventId, and for one missing note', () => {
    const { eventId: _eventId, ...noEventId } = PAYLOAD;
    const { note: _note, ...noNote } = PAYLOAD;

    expect(parseThreadOutcomePayload(noEventId)).toBeNull();
    expect(parseThreadOutcomePayload(noNote)).toBeNull();
  });

  it('returns null for a missing threadId, projectId or requester id, and for a non-object', () => {
    const { threadId: _threadId, ...noThreadId } = PAYLOAD;
    const { projectId: _projectId, ...noProjectId } = PAYLOAD;
    const { requester: _requester, ...noRequester } = PAYLOAD;

    expect(parseThreadOutcomePayload(noThreadId)).toBeNull();
    expect(parseThreadOutcomePayload(noProjectId)).toBeNull();
    expect(parseThreadOutcomePayload(noRequester)).toBeNull();
    expect(parseThreadOutcomePayload({ ...PAYLOAD, requester: { type: 'USER' } })).toBeNull();
    expect(parseThreadOutcomePayload(null)).toBeNull();
    expect(parseThreadOutcomePayload([])).toBeNull();
    expect(parseThreadOutcomePayload('fleet_thread_outcome')).toBeNull();
  });

  it('AC-6: returns null for a requester type SYSTEM, and for a wake that is the string true', () => {
    expect(parseThreadOutcomePayload({ ...PAYLOAD, requester: { type: 'SYSTEM', id: 'sys' } })).toBeNull();
    expect(parseThreadOutcomePayload({ ...PAYLOAD, wake: 'true' })).toBeNull();
  });
});

describe('thread outcome constants (US-003)', () => {
  it('names the outbox event type fleet_thread_outcome', () => {
    expect(FLEET_THREAD_OUTCOME).toBe('fleet_thread_outcome');
  });

  it('fixes the wake text the subscriber inserts', () => {
    expect(THREAD_WAKE_TEXT).toBe(
      'Koda: work you started has an update. Read the updates above, tell the person what happened and suggest the '
      + 'next step. Do not propose a new job, requeue or flow unless the person asks for it.',
    );
  });
});

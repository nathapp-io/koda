import { describe, expect, it } from 'vitest';
import {
  FLOW_NOTE_DETAIL_MAX,
  flowCompletedNote,
  flowFeatureReadyNote,
  flowQuestionsNote,
  flowRetriedNote,
  flowStartedNote,
  flowStepNote,
  flowStopId,
  flowStoppedNote,
  flowWaitingMergeNote,
} from './flow-thread-notes';

describe('flow thread notes (US-006)', () => {
  it('names a stop by the attempt that ended it, or by the flow when there is none', () => {
    expect(flowStopId('flow-1', { id: 'j9', leaseEpoch: 3 })).toBe('flow-1:stopped:j9:3');
    expect(flowStopId('flow-1', null)).toBe('flow-1:stopped');
  });

  it('builds the started note naming the given feature', () => {
    expect(flowStartedNote('flow-1', 'f')).toBe('Flow flow-1 (f) started.');
  });

  it('builds the retry note with the step and job', () => {
    expect(flowRetriedNote('flow-1', 'f', 'FIX', 'j9')).toBe('Flow flow-1 (f): step FIX is being tried again, job j9.');
  });

  it('builds the step note with the step feature, step and job', () => {
    expect(flowStepNote('flow-1', 'g', 'PLAN', 'j9')).toBe('Flow flow-1 (g): step PLAN started, job j9.');
  });

  it.each([
    [7, 'Flow flow-1: feature f is ready (PR #7).'],
    [null, 'Flow flow-1: feature f is ready.'],
  ] as const)('builds the feature ready note for prNumber %s', (prNumber, expected) => {
    expect(flowFeatureReadyNote('flow-1', 'f', prNumber)).toBe(expected);
  });

  it('builds the waiting merge note without a feature', () => {
    expect(flowWaitingMergeNote('flow-1')).toBe('Flow flow-1 is waiting for its pull requests to be merged.');
  });

  it('builds the questions note with the step and question count', () => {
    expect(flowQuestionsNote('flow-1', 'f', 'PRD_REVIEW', 2))
      .toBe('Flow flow-1 (f) is waiting for an answer at PRD_REVIEW: 2 question(s). Answer them on the flow page.');
  });

  it('AC-8: quotes stop detail and replaces line breaks with one space', () => {
    expect(flowStoppedNote('flow-1', 'f', 'step_failed', 'first\nsecond'))
      .toBe('Flow flow-1 (f) stopped: step_failed, detail "first second"');
  });

  it('AC-9: omits the detail clause when the detail is empty', () => {
    expect(flowStoppedNote('flow-1', 'f', 'internal_error', ''))
      .toBe('Flow flow-1 (f) stopped: internal_error');
  });

  it('AC-2: flowStoppedNote cuts a detail longer than 300 characters to its first 300 followed by …', () => {
    const detail = `${'x'.repeat(FLOW_NOTE_DETAIL_MAX)}never-shown`;
    expect(flowStoppedNote('flow-1', 'f', 'step_failed', detail))
      .toBe(`Flow flow-1 (f) stopped: step_failed, detail "${'x'.repeat(FLOW_NOTE_DETAIL_MAX)}…"`);
  });

  it('keeps a stop detail at exactly 300 characters whole', () => {
    const detail = 'x'.repeat(FLOW_NOTE_DETAIL_MAX);
    expect(flowStoppedNote('flow-1', 'f', 'step_failed', detail))
      .toBe(`Flow flow-1 (f) stopped: step_failed, detail "${detail}"`);
  });

  it('omits the detail clause of a stopped note when there is none', () => {
    expect(flowStoppedNote('flow-1', 'f', 'internal_error', '')).toBe('Flow flow-1 (f) stopped: internal_error');
  });

  it.each([
    [7, 'Flow flow-1 (f) completed. PR #7.'],
    [null, 'Flow flow-1 (f) completed.'],
  ] as const)('builds the completed note for prNumber %s', (prNumber, expected) => {
    expect(flowCompletedNote('flow-1', 'f', prNumber)).toBe(expected);
  });
});

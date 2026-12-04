import { effectiveReviewTiming } from './review-timing';

describe('effectiveReviewTiming', () => {
  it("AC-1: uses instance interval defaults when repo timing is unset", () => {
    expect(effectiveReviewTiming({ autoReviewTrigger: null, autoReviewIntervalMinutes: null }, { trigger: 'interval', intervalMinutes: 5 })).toEqual({ trigger: 'interval', backupIntervalMinutes: 5 });
  });

  it('AC-2: uses the repo interval when repo trigger is interval', () => {
    expect(effectiveReviewTiming({ autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 30 }, { trigger: 'interval', intervalMinutes: 5 })).toEqual({ trigger: 'interval', backupIntervalMinutes: 30 });
  });

  it('AC-3: preserves instance backup interval for an instant repo', () => {
    expect(effectiveReviewTiming({ autoReviewTrigger: 'instant', autoReviewIntervalMinutes: null }, { trigger: 'interval', intervalMinutes: 7 })).toEqual({ trigger: 'instant', backupIntervalMinutes: 7 });
  });

  it('AC-4: inherits an instance instant trigger', () => {
    expect(effectiveReviewTiming({ autoReviewTrigger: null, autoReviewIntervalMinutes: null }, { trigger: 'instant', intervalMinutes: 5 }).trigger).toBe('instant');
  });
});

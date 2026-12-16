import { ValidationAppException } from '@nathapp/nestjs-common';
import { decisionPayload, readApprovalDecision, validateAnswerRequestId, validateApprovalDecision, validateWebTrust } from './thread-decision';

/** thread-agents-modes US-008: the decision payload's own bounds, before it reaches the thread's pending list. */
describe('thread approval decision input', () => {
  it('reads allow and deny, and nothing else, as a decision', () => {
    expect(readApprovalDecision('allow')).toBe('allow');
    expect(readApprovalDecision('deny')).toBe('deny');
    for (const value of ['maybe', '', null, undefined, 1, true, { decision: 'allow' }]) expect(readApprovalDecision(value)).toBeNull();
  });

  it('validates a decision and names decision when it is unknown', () => {
    expect(validateApprovalDecision('deny')).toBe('deny');
    expect(() => validateApprovalDecision('maybe')).toThrow(expect.objectContaining({ args: { reason: 'decision' } }));
    expect(() => validateApprovalDecision('maybe')).toThrow(ValidationAppException);
  });

  it('bounds the request id from the route and names requestId when it is not usable', () => {
    expect(validateAnswerRequestId('r1')).toBe('r1');
    expect(validateAnswerRequestId('x'.repeat(128))).toBe('x'.repeat(128));
    for (const value of ['', 'x'.repeat(129), null, undefined, 7, ['r1']]) {
      expect(() => validateAnswerRequestId(value)).toThrow(expect.objectContaining({ args: { reason: 'requestId' } }));
    }
  });

  it('builds the payload the runner reads: the request id and the decision, nothing else', () => {
    expect(decisionPayload('r1', 'allow')).toEqual({ requestId: 'r1', decision: 'allow' });
  });

  it('forwards a validated grant unchanged in the allow payload (AC-3)', () => {
    const trust = validateWebTrust('allow', { grant: 'until-next-read', throughReadCount: 5 });
    expect(decisionPayload('r1', 'allow', trust)).toEqual({ requestId: 'r1', decision: 'allow', webTrust: { grant: 'until-next-read', throughReadCount: 5 } });
    const confirmed = validateWebTrust('allow', { grant: 'until-next-read', throughReadCount: 5, confirmOmitted: true });
    expect(decisionPayload('r1', 'allow', confirmed).webTrust).toEqual({ grant: 'until-next-read', throughReadCount: 5, confirmOmitted: true });
    expect(validateWebTrust('allow', undefined)).toBeUndefined();
  });

  it('refuses a malformed grant as threads.input (AC-4)', () => {
    const ok = { grant: 'until-next-read', throughReadCount: 5 };
    const bad: Array<[Parameters<typeof validateWebTrust>[0], unknown]> = [
      ['allow', null], ['allow', 'x'], ['allow', []], ['allow', { ...ok, extra: 1 }], ['allow', { ...ok, grant: 'forever' }],
      ['allow', { ...ok, throughReadCount: 0 }], ['allow', { ...ok, throughReadCount: -1 }], ['allow', { ...ok, throughReadCount: 1.5 }],
      ['allow', { ...ok, throughReadCount: 2 ** 53 }], ['allow', { ...ok, throughReadCount: '5' }],
      ['allow', { ...ok, confirmOmitted: false }], ['allow', { ...ok, confirmOmitted: 'true' }], ['allow', { ...ok, confirmOmitted: undefined }],
      ['deny', ok],
    ];
    for (const [decision, value] of bad) {
      expect(() => validateWebTrust(decision, value)).toThrow(ValidationAppException);
    }
  });
});

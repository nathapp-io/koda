import { ValidationAppException } from '@nathapp/nestjs-common';
import type { ThreadAnswerPayload } from '../common/thread-jobs';

/**
 * thread-agents-modes US-008: the decision half of a `THREAD_ANSWER`.
 *
 * A text answer and a decision share one command type and one route key; what separates them is the payload. The
 * decision form carries `{ requestId, decision }`, which `command()` checks against `pendingApprovals` instead of
 * `pendingQuestion`, so an approval decision never satisfies a text question and the reverse.
 */
export const THREAD_APPROVAL_DECISIONS = ['allow', 'deny'] as const;
export type ThreadApprovalDecision = (typeof THREAD_APPROVAL_DECISIONS)[number];
/** The decision form of the answer payload, as the runner reads it (US-009). */
export type ThreadDecisionPayload = Extract<ThreadAnswerPayload, { decision: ThreadApprovalDecision }>;

/** At most this many characters in a request id, the same bound the text answer takes. */
export const THREAD_REQUEST_ID_MAX = 128;

/** The request id from a route parameter: a non-empty string within the stored bound. */
export function validateAnswerRequestId(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > THREAD_REQUEST_ID_MAX) {
    throw new ValidationAppException({ reason: 'requestId' }, 'threads.input');
  }
  return value;
}

/** The stored decision of a payload, or null when the payload is a text answer. */
export function readApprovalDecision(value: unknown): ThreadApprovalDecision | null {
  return value === 'allow' || value === 'deny' ? value : null;
}

/** `allow` or `deny`; anything else names `decision`, so a client typo is not a silent refusal. */
export function validateApprovalDecision(value: unknown): ThreadApprovalDecision {
  const decision = readApprovalDecision(value);
  if (decision === null) throw new ValidationAppException({ reason: 'decision' }, 'threads.input');
  return decision;
}

/** The raw grant a client sends with an allow decision (thread-web-trust US-005). */
export interface ThreadWebTrustInput {
  grant: 'until-next-read';
  throughReadCount: number;
  confirmOmitted?: true;
}

/**
 * The grant `value` carries, or undefined when absent. Anything malformed, or a grant on a deny, is a 400
 * `threads.input`: `null`, extra fields, another grant, a bad count, a `confirmOmitted` other than literal true.
 */
export function validateWebTrust(decision: ThreadApprovalDecision, value: unknown): ThreadWebTrustInput | undefined {
  if (value === undefined) return undefined;
  const bad = () => new ValidationAppException({ reason: 'webTrust' }, 'threads.input');
  if (decision !== 'allow' || typeof value !== 'object' || value === null || Array.isArray(value)) throw bad();
  const row = value as Record<string, unknown>;
  const keys = Object.keys(row);
  if (keys.some((key) => key !== 'grant' && key !== 'throughReadCount' && key !== 'confirmOmitted')) throw bad();
  if (row.grant !== 'until-next-read') throw bad();
  const count = row.throughReadCount;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) throw bad();
  if (Object.hasOwn(row, 'confirmOmitted') && row.confirmOmitted !== true) throw bad();
  return { grant: 'until-next-read', throughReadCount: count, ...(row.confirmOmitted === true ? { confirmOmitted: true as const } : {}) };
}

/** The payload a decision sends; the shape `pendingApprovals` is checked against in `command()`. */
export function decisionPayload(requestId: string, decision: ThreadApprovalDecision, webTrust?: ThreadWebTrustInput): ThreadDecisionPayload {
  if (webTrust !== undefined && decision === 'allow') return { requestId, decision, webTrust };
  return { requestId, decision };
}

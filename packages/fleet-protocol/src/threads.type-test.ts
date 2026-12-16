/**
 * Type-level acceptance tests for the thread web review and trust contracts (US-001).
 * Run through the package's `type-check` script: every `Expect<Equal<...>>` must hold and
 * every `@ts-expect-error` must suppress a real error.
 */
import type { ThreadAnswerPayload, ThreadWebReview, ThreadWebTrust } from './index';

type Expect<T extends true> = T;
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false;

// AC-1: ThreadWebReview carries a numeric readCount, boolean incomplete and ordered reads of
// numeric seq with string title and url.
type ReviewReadCount = Expect<Equal<ThreadWebReview['readCount'], number>>;
type ReviewIncomplete = Expect<Equal<ThreadWebReview['incomplete'], boolean>>;
type ReviewReads = Expect<Equal<ThreadWebReview['reads'], Array<{ seq: number; title: string; url: string }>>>;

const validReview: ThreadWebReview = {
  readCount: 5,
  incomplete: true,
  reads: [
    { seq: 5, title: 'Guide', url: 'https://example.org/guide' },
    { seq: 5, title: 'FAQ', url: 'https://example.org/faq' },
  ],
};

const completeReview: ThreadWebReview = { readCount: 0, incomplete: false, reads: [] };

// @ts-expect-error readCount is required
const reviewMissingReadCount: ThreadWebReview = { incomplete: false, reads: [] };

// @ts-expect-error incomplete is required
const reviewMissingIncomplete: ThreadWebReview = { readCount: 0, reads: [] };

// @ts-expect-error reads is required
const reviewMissingReads: ThreadWebReview = { readCount: 0, incomplete: false };

// @ts-expect-error seq must be a number
const reviewStringSeq: ThreadWebReview = { readCount: 1, incomplete: false, reads: [{ seq: '1', title: 'x', url: 'u' }] };

// @ts-expect-error title must be a string
const reviewNumericTitle: ThreadWebReview = { readCount: 1, incomplete: false, reads: [{ seq: 1, title: 1, url: 'u' }] };

// @ts-expect-error url must be a string
const reviewNumericUrl: ThreadWebReview = { readCount: 1, incomplete: false, reads: [{ seq: 1, title: 'x', url: 1 }] };

export { validReview, completeReview, reviewMissingReadCount, reviewMissingIncomplete, reviewMissingReads, reviewStringSeq, reviewNumericTitle, reviewNumericUrl };

// AC-2: ThreadWebTrust carries literal grant `until-next-read`, numeric throughReadCount and
// optional literal true confirmOmitted.
type TrustGrant = Expect<Equal<ThreadWebTrust['grant'], 'until-next-read'>>;
type TrustThroughReadCount = Expect<Equal<ThreadWebTrust['throughReadCount'], number>>;
type TrustConfirmOmitted = Expect<Equal<ThreadWebTrust['confirmOmitted'], true | undefined>>;

const trustWithoutConfirmation: ThreadWebTrust = { grant: 'until-next-read', throughReadCount: 5 };
const trustWithConfirmation: ThreadWebTrust = { grant: 'until-next-read', throughReadCount: 5, confirmOmitted: true };

// @ts-expect-error grant must be the literal until-next-read
const trustWrongGrant: ThreadWebTrust = { grant: 'forever', throughReadCount: 5 };

// @ts-expect-error throughReadCount must be a number
const trustStringCount: ThreadWebTrust = { grant: 'until-next-read', throughReadCount: '5' };

// @ts-expect-error throughReadCount is required
const trustMissingCount: ThreadWebTrust = { grant: 'until-next-read' };

// @ts-expect-error confirmOmitted must be literal true
const trustFalseConfirmation: ThreadWebTrust = { grant: 'until-next-read', throughReadCount: 5, confirmOmitted: false };

// @ts-expect-error confirmOmitted must be literal true
const trustStringConfirmation: ThreadWebTrust = { grant: 'until-next-read', throughReadCount: 5, confirmOmitted: 'true' };

export { trustWithoutConfirmation, trustWithConfirmation, trustWrongGrant, trustStringCount, trustMissingCount, trustFalseConfirmation, trustStringConfirmation };

// AC-3: ThreadAnswerPayload keeps the text, deny and allow forms, and admits optional webTrust
// on the allow variant only.
type TextVariant = Extract<ThreadAnswerPayload, { text: string }>;
type DenyVariant = Extract<ThreadAnswerPayload, { decision: 'deny' }>;
type AllowVariant = Extract<ThreadAnswerPayload, { decision: 'allow' }>;
type TextWebTrust = Expect<Equal<TextVariant['webTrust'], undefined>>;
type DenyWebTrust = Expect<Equal<DenyVariant['webTrust'], undefined>>;
type AllowWebTrust = Expect<Equal<AllowVariant['webTrust'], ThreadWebTrust | undefined>>;

const textAnswer: ThreadAnswerPayload = { requestId: 'req-1', text: 'hello' };
const denyAnswer: ThreadAnswerPayload = { requestId: 'req-1', decision: 'deny' };
const allowAnswer: ThreadAnswerPayload = { requestId: 'req-1', decision: 'allow' };
const allowAnswerWithTrust: ThreadAnswerPayload = {
  requestId: 'req-1',
  decision: 'allow',
  webTrust: { grant: 'until-next-read', throughReadCount: 5, confirmOmitted: true },
};

// @ts-expect-error an answer needs text or a decision
const emptyAnswer: ThreadAnswerPayload = { requestId: 'req-1' };

// @ts-expect-error requestId is required
const answerMissingRequestId: ThreadAnswerPayload = { decision: 'allow' };

// @ts-expect-error webTrust must be a valid grant
const allowWithInvalidTrust: ThreadAnswerPayload = { requestId: 'req-1', decision: 'allow', webTrust: { grant: 'forever', throughReadCount: 5 } };

const grant: ThreadWebTrust = { grant: 'until-next-read', throughReadCount: 5 };
// @ts-expect-error text cannot carry a grant
const textWithGrant: ThreadAnswerPayload = { requestId: 'r', text: 'x', webTrust: grant };
// @ts-expect-error a deny cannot carry a grant
const denyWithGrant: ThreadAnswerPayload = { requestId: 'r', decision: 'deny', webTrust: grant };
// @ts-expect-error an allow cannot carry text
const allowWithText: ThreadAnswerPayload = { requestId: 'r', decision: 'allow', text: 'x', webTrust: grant };
const viaVar = { requestId: 'r', decision: 'deny' as const, webTrust: grant };
// @ts-expect-error a deny through a variable still cannot carry a grant
const denyViaVar: ThreadAnswerPayload = viaVar;

export { textWithGrant, denyWithGrant, allowWithText, denyViaVar, textAnswer, denyAnswer, allowAnswer, allowAnswerWithTrust, emptyAnswer, answerMissingRequestId, allowWithInvalidTrust };

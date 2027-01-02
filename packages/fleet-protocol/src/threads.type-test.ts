/**
 * Type-level acceptance tests for the thread web review and trust contracts (US-001).
 * Run through the package's `type-check` script: every `Expect<Equal<...>>` must hold and
 * every `@ts-expect-error` must suppress a real error.
 */
import type {
  RunnerCapabilities,
  ThreadAnswerPayload,
  ThreadAssign,
  ThreadMockSet,
  ThreadMockSkipReason,
  ThreadOpenWorktreeRefusal,
  ThreadOpenWorktreeRequest,
  ThreadOpenWorktreeResponse,
  ThreadPublishPayload,
  ThreadRunnerLine,
  ThreadWebReview,
  ThreadWebTrust,
  ThreadWorktreeAssign,
} from './index';
import { THREAD_LIMITS } from './index';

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

// US-001 worktree protocol contracts. branch fix B4: a worktree entry also carries the target repository's forge
// (`provider`, and `host` when the repository names one), both optional so an older API's entry stays assignable.
type WorktreeKeys = Expect<Equal<keyof ThreadWorktreeAssign, 'repoId' | 'owner' | 'name' | 'defaultBranch' | 'cloneUrl' | 'feature' | 'baseRef' | 'provider' | 'host'>>;
type WorktreeStrings = Expect<Equal<ThreadWorktreeAssign[keyof Pick<ThreadWorktreeAssign, 'repoId' | 'owner' | 'name' | 'defaultBranch' | 'cloneUrl' | 'feature' | 'baseRef'>], string>>;
type WorktreeForge = Expect<Equal<Pick<ThreadWorktreeAssign, 'provider' | 'host'>, { provider?: 'github' | 'gitlab'; host?: string }>>;
type AssignWorktrees = Expect<Equal<ThreadAssign['worktrees'], ThreadWorktreeAssign[] | undefined>>;
type AssignTargetRepoId = Expect<Equal<ThreadAssign['targetRepoId'], string | undefined>>;
type PublishPayload = Expect<Equal<ThreadPublishPayload, { repoId?: string; mocks?: ThreadMockSet } | { repoId?: string; openPr: true; prBody: string; mocks?: ThreadMockSet }>>;
type Refusal = Expect<Equal<ThreadOpenWorktreeRefusal, 'thread_not_project' | 'repo_unknown' | 'repo_not_fetchable' | 'feature_invalid' | 'baseRef_invalid' | 'forbidden' | 'worktree_exists' | 'feature_taken' | 'worktree_limit'>>;
type WorktreeLimit = Expect<Equal<typeof THREAD_LIMITS['maxWorktrees'], 100>>;
type ThreadLimits = Expect<Equal<typeof THREAD_LIMITS, {
  readonly messageMaxBytes: 32_768;
  readonly maxNativeModels: 32;
  readonly maxNativeCatalogModels: 256;
  readonly maxAcpAgents: 8;
  readonly maxArchivedThreadIds: 100;
  readonly maxWorktrees: 100;
}>>;
type Capability = Expect<Equal<RunnerCapabilities['threadWorktrees'], true | undefined>>;
type Request = Expect<Equal<ThreadOpenWorktreeRequest, { repo: string; feature: string; baseRef?: string }>>;
type Response = Expect<Equal<ThreadOpenWorktreeResponse, { ok: true; worktree: ThreadWorktreeAssign; created: boolean } | { ok: false; reason: ThreadOpenWorktreeRefusal }>>;
type WriteRepoIds = Expect<Equal<Extract<ThreadRunnerLine, { type: 'write_doc' | 'published' | 'publish_failed' | 'discarded' | 'discard_failed' }>['repoId'], string | undefined>>;
type StaleRepoIds = Expect<Equal<Extract<ThreadRunnerLine, { type: 'session_started' }>['staleRepoIds'], string[] | undefined>>;

const legacyThreadAssign: ThreadAssign = {
  threadId: 'thread-1', action: 'SESSION', feature: 'feature', resume: false,
  instructions: '', backend: { kind: 'native' }, skills: [], initialMessage: null,
};
const worktreeAssign: ThreadAssign = { ...legacyThreadAssign, worktrees: [], targetRepoId: 'repo-1' };
const worktreeResponse: ThreadOpenWorktreeResponse = { ok: true, worktree: { repoId: 'r', owner: 'o', name: 'n', defaultBranch: 'main', cloneUrl: 'url', feature: 'f', baseRef: 'main' }, created: true };
// @ts-expect-error unknown is not a protocol refusal
const unknownWorktreeRefusal: ThreadOpenWorktreeResponse = { ok: false, reason: 'unknown' };

const writeLines: ThreadRunnerLine[] = [
  { type: 'write_doc', at: '', path: 'spec.md', bytes: 1, repoId: 'r' },
  { type: 'published', at: '', sha: 'sha', paths: [], ignored: [], specPresent: true, repoId: 'r' },
  { type: 'publish_failed', at: '', reason: 'git_error', repoId: 'r' },
  { type: 'discarded', at: '', tipSha: 'sha', repoId: 'r' },
  { type: 'discard_failed', at: '', reason: 'git_error', repoId: 'r' },
  { type: 'session_started', at: '', resumed: false, backend: { kind: 'native' }, skillShas: [], staleRepoIds: ['r'] },
];
const capabilities: RunnerCapabilities = { nax: { version: '1', protocols: ['native'] }, sandbox: { available: true, probedAt: '' }, profiles: {}, credentials: [], tools: { git: true, gh: true, glab: true }, executors: ['host'], threadWorktrees: true };
void [capabilities, worktreeAssign, worktreeResponse, unknownWorktreeRefusal, writeLines];

// ---- mock-publish: the mocks a thread publish carries ----

export type MockPublishContracts = [
  Expect<Equal<ThreadAssign['mocks'], ThreadMockSet | undefined>>,
  Expect<Equal<ThreadPublishPayload['mocks'], ThreadMockSet | undefined>>,
  Expect<Equal<RunnerCapabilities['threadMocks'], true | undefined>>,
  Expect<Equal<ThreadMockSkipReason, 'unsupported' | 'fetch_failed' | 'checksum_mismatch' | 'unsafe_path' | 'not_committed' | 'too_many_paths' | 'write_failed'>>,
];

type PublishedLine = Extract<ThreadRunnerLine, { type: 'published' }>;
const publishedBase = { type: 'published', at: '', sha: '', paths: [], ignored: [], specPresent: false } satisfies PublishedLine;
export const publishedWithMocks: PublishedLine = { ...publishedBase, mockSetSha256: 'a' };
export const publishedSkippingMocks: PublishedLine = { ...publishedBase, mockSetSha256: 'a', mockSkip: 'unsupported' };
export const publishedWithoutMocks: PublishedLine = publishedBase;
// @ts-expect-error -- a skip names the set it was for
export const publishedSkippingNoSet: PublishedLine = { ...publishedBase, mockSkip: 'unsupported' };

// US-001 leftovers wire contracts.
import type { JobLeftovers, SyncRequest, SyncResponse } from './index';
type LeftoverCapability = Expect<Equal<RunnerCapabilities['leftovers'], true | undefined>>;
type LeftoverShape = Expect<Equal<JobLeftovers, { jobId: string; processes: number; programs: string[] }>>;
type RequestLeftovers = Expect<Equal<SyncRequest['leftovers'], JobLeftovers[] | undefined>>;
type ResponseStopLeftovers = Expect<Equal<SyncResponse['stopLeftovers'], string[] | undefined>>;
const legacyRequest: SyncRequest = { protocolVersion: 4, bootId: 'boot', daemonVersion: '1', freeSlots: 1, jobs: [], commandAcks: [], tokenRequests: [] };
const requestWithNoLeftovers: SyncRequest = { ...legacyRequest, leftovers: [] };
const leftoverRequest: SyncRequest = { ...legacyRequest, leftovers: [{ jobId: 'job-1', processes: 2, programs: ['node'] }] };
const legacyResponse: SyncResponse = { jobAcks: [], commands: [], gitTokens: [], gitTokenErrors: [], unknownJobIds: [] };
const responseWithStop: SyncResponse = { ...legacyResponse, stopLeftovers: ['job-1'] };
// @ts-expect-error capability is a presence-only literal flag
const falseLeftoversCapability: RunnerCapabilities['leftovers'] = false;
// @ts-expect-error leftovers need a numeric process count
const invalidLeftover: JobLeftovers = { jobId: 'job-1', processes: '2', programs: [] };
void [legacyRequest, requestWithNoLeftovers, leftoverRequest, legacyResponse, responseWithStop, falseLeftoversCapability, invalidLeftover];

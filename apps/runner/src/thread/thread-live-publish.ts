import { THREAD_PR_LIMITS, parseThreadMockSet, type ThreadMockSet, type ThreadPublishedPr } from '@nathapp/fleet-protocol';
import type { RepoMutex } from '../supervisor/repo-mutex';
import { runThreadPrStep, type ThreadPrRepo } from './thread-publish-pr';
import type { ThreadPublishInput, ThreadPublishResult } from './thread-job-run';
import type { ThreadEventWriter } from './thread-event-writer';

/**
 * US-013: what one live publication addresses — the worktree, the mutex key and the branch it publishes. `repoId`
 * and `pr` are set for a PROJECT worktree only: the repository whose line it writes, and whose PR step it runs. A
 * REPO session's single worktree names neither.
 */
export interface ThreadPublishTarget {
  readonly worktree: string;
  readonly repoKey: string;
  readonly feature: string;
  readonly repoId?: string;
  readonly pr?: ThreadPrRepo;
}

/** US-013: which worktree a command names, or why the command cannot be taken. */
export type ThreadTargetResolution =
  | { readonly ok: true; readonly target: ThreadPublishTarget }
  | { readonly ok: false; readonly detail: 'bad_payload' | 'no_worktree' };

/**
 * US-010: what one `THREAD_PUBLISH` command asked for: the publish input is built per command from it, so a command
 * that asked for no PR reserves no PR bytes on the `published` line and runs no PR step. US-013: it carries the
 * worktree the command named.
 */
export interface ThreadPublishRequest {
  readonly reservePr: boolean;
  /** The command's validated PR body; present exactly when the request asked for a PR. */
  readonly prBody?: string;
  /** mock-publish: the command's validated mock set; absent when it sent none. */
  readonly mocks?: ThreadMockSet;
  readonly target: ThreadPublishTarget;
}

export interface ThreadLivePublishOptions {
  readonly publish: (input: ThreadPublishInput) => Promise<ThreadPublishResult>;
  /**
   * US-013: which worktree the payload's `repoId` names. A REPO session answers its single worktree for a payload
   * that names no repository; a PROJECT session refuses `no_worktree` when the payload names none of its worktrees.
   */
  readonly target: (repoId: string | undefined) => ThreadTargetResolution;
  /** Builds the publish input for one command's request. */
  readonly input: (request: ThreadPublishRequest) => ThreadPublishInput;
  /**
   * US-010: the host's PR step, run after the publish succeeded, for the worktree the command named. It reports a
   * stopped run itself, so this class only decides whether a line may still be written.
   */
  readonly publishPullRequest: (target: ThreadPublishTarget, prBody: string) => Promise<ThreadPublishedPr>;
  readonly writer: () => ThreadEventWriter | null;
  readonly turnRunning: () => boolean;
  readonly stopped: () => boolean;
  /**
   * US-010: a cancel was requested or the run was halted. A close keeps a publication's line (the stream waits for it),
   * but a cancelled or halted run has no verdict left to report from a PR step that was pending when it arrived.
   */
  readonly cancelled: () => boolean;
  readonly stopIdle: () => void;
  readonly armIdle: () => void;
}

/**
 * #687: the most publications one session holds at once (the running one plus those queued behind it). A PROJECT
 * thread has a handful of worktrees, so a small constant covers any real burst while a runaway client cannot grow
 * the queue without limit; past it a command is refused `publishing`, as before the queue existed.
 */
export const MAX_QUEUED_PUBLISHES = 16;

/**
 * Owns the session's live publications and serializes their results with session close and input. #687: a command
 * accepted while another publication is in flight is chained behind it and runs after it, one at a time in arrival
 * order, each against the worktree it named.
 */
export class ThreadLivePublish {
  /** The last chained publication; resolves once every accepted one has finished. Null while none is held. */
  private tail: Promise<void> | null = null;
  /** Accepted publications that have not finished: the running one plus those queued. */
  private held = 0;
  constructor(private readonly options: ThreadLivePublishOptions) {}

  command(payload: unknown = {}): { result: 'ok' | 'rejected'; detail?: string } {
    const request = readPublishRequest(payload);
    if (request === null) return { result: 'rejected', detail: 'bad_payload' };
    // US-013: the worktree is resolved before anything else, so a command naming none of this session's worktrees
    // reserves nothing, stops no idle timer and starts no publication.
    const resolved = this.options.target(request.repoId);
    if (!resolved.ok) return { result: 'rejected', detail: resolved.detail };
    if (this.options.turnRunning()) return { result: 'rejected', detail: 'turn_running' };
    if (this.held >= MAX_QUEUED_PUBLISHES) return { result: 'rejected', detail: 'publishing' };
    this.options.stopIdle();
    // Defer execute so `tail` is installed before calling host code. `publish` may throw
    // synchronously, in which case execute's finally block must not be overwritten afterwards.
    const run = () => this.execute({ ...request, target: resolved.target });
    // The earlier publication's failure belongs to its own wait; this one still runs after it.
    this.tail = (this.tail ?? Promise.resolve()).then(run, run);
    this.held += 1;
    return { result: 'ok' };
  }

  get publishing(): boolean { return this.held > 0; }
  /** Resolves once every accepted publication, including any accepted while waiting, has finished. */
  async wait(): Promise<void> {
    while (this.tail !== null) await this.tail;
  }

  private async execute(request: ThreadPublishRequest): Promise<void> {
    try {
      // R-M1: a cancel or halt that landed while this publication was queued skips it, so a cancelled session does not
      // run every queued git publish before it can close.
      if (this.options.stopped() || this.options.cancelled()) return;
      let result: ThreadPublishResult;
      try { result = await this.options.publish(this.options.input(request)); }
      catch { result = { ok: false, reason: 'git_error' }; }
      // The publish and the PR step are both pending operations: a cancel or a halt that landed during either one owns
      // the stream, so this publication writes its line only while the run still accepts it.
      if (this.options.stopped()) return;
      const prBody = result.ok ? request.prBody : undefined;
      let pr: ThreadPublishedPr | undefined;
      if (prBody !== undefined) {
        const outcome = await runThreadPrStep(() => this.options.publishPullRequest(request.target, prBody));
        // A cancelled or halted run (or a step that stopped) writes neither the published line nor publish_failed: the
        // publication it would report was interrupted, and its PR step has no verdict to give.
        if (outcome.kind === 'stopped' || this.options.cancelled()) return;
        pr = outcome.pr;
      }
      const writer = this.options.writer();
      if (writer === null) return;
      const repoId = request.target.repoId;
      // A PR that failed is still a successful local publication: its error rides on the `published` line.
      if (result.ok) {
        writer.published({
          ...result,
          ...(pr === undefined ? {} : { pr }),
          ...(repoId === undefined ? {} : { repoId }),
        });
      } else writer.publishFailed(result.reason, repoId);
    } finally {
      this.held -= 1;
      // Idle re-arms only after the last queued publication, not between them.
      if (this.held === 0) {
        this.tail = null;
        if (!this.options.stopped()) this.options.armIdle();
      }
    }
  }
}

/**
 * The `THREAD_PUBLISH` payload: `{}`, optional `repoId` and `mocks`, and optionally `openPr: true` with a body of
 * 1..maxBodyChars.
 */
function readPublishRequest(payload: unknown): { reservePr: boolean; prBody?: string; repoId?: string; mocks?: ThreadMockSet } | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const value = payload as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.some((key) => !['repoId', 'openPr', 'prBody', 'mocks'].includes(key))) return null;
  const { repoId, openPr, prBody, mocks } = value;
  if (repoId !== undefined && (typeof repoId !== 'string' || repoId.length === 0)) return null;
  const set = mocks === undefined ? undefined : parseThreadMockSet(mocks);
  if (set === null) return null;
  const named = { ...(repoId === undefined ? {} : { repoId }), ...(set === undefined ? {} : { mocks: set }) };
  if (!keys.includes('openPr') && !keys.includes('prBody')) return { reservePr: false, ...named };
  if (openPr !== true || typeof prBody !== 'string' || prBody.length < 1 || prBody.length > THREAD_PR_LIMITS.maxBodyChars) return null;
  return { reservePr: true, prBody, ...named };
}

export function publishInputMutex(mutex: Pick<RepoMutex, 'acquire'> & Partial<Pick<RepoMutex, 'isLocked'>>): Pick<RepoMutex, 'acquire' | 'isLocked'> {
  return { acquire: (key) => mutex.acquire(key), isLocked: (key) => mutex.isLocked ? mutex.isLocked(key) : false };
}

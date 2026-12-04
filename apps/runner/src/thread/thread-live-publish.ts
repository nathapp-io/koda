import { THREAD_PR_LIMITS, type ThreadPublishedPr } from '@nathapp/fleet-protocol';
import type { RepoMutex } from '../supervisor/repo-mutex';
import { runThreadPrStep } from './thread-publish-pr';
import type { ThreadPublishInput, ThreadPublishResult } from './thread-job-run';
import type { ThreadEventWriter } from './thread-event-writer';

/**
 * US-010: what one `THREAD_PUBLISH` command asked for. The publish input is built per command from it, so a command
 * that asked for no PR reserves no PR bytes on the `published` line and runs no PR step.
 */
export interface ThreadPublishRequest {
  readonly reservePr: boolean;
  /** The command's validated PR body; present exactly when the request asked for a PR. */
  readonly prBody?: string;
}

export interface ThreadLivePublishOptions {
  readonly publish: (input: ThreadPublishInput) => Promise<ThreadPublishResult>;
  /** Builds the publish input for one command's request. */
  readonly input: (request: ThreadPublishRequest) => ThreadPublishInput;
  /**
   * US-010: the host's PR step, run after the publish succeeded. It reports a stopped run itself, so this class only
   * decides whether a line may still be written.
   */
  readonly publishPullRequest: (prBody: string) => Promise<ThreadPublishedPr>;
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

/** Owns the single in-flight publish and serializes its result with session close and input. */
export class ThreadLivePublish {
  private pending: Promise<void> | null = null;
  constructor(private readonly options: ThreadLivePublishOptions) {}

  command(payload: unknown = {}): { result: 'ok' | 'rejected'; detail?: string } {
    const request = readPublishRequest(payload);
    if (request === null) return { result: 'rejected', detail: 'bad_payload' };
    if (this.options.turnRunning()) return { result: 'rejected', detail: 'turn_running' };
    if (this.pending !== null) return { result: 'rejected', detail: 'publishing' };
    this.options.stopIdle();
    // Defer execute so `pending` is installed before calling host code. `publish` may throw
    // synchronously, in which case execute's finally block must not be overwritten afterwards.
    const pending = Promise.resolve().then(() => this.execute(request));
    this.pending = pending;
    return { result: 'ok' };
  }

  get publishing(): boolean { return this.pending !== null; }
  async wait(): Promise<void> { await this.pending; }

  private async execute(request: ThreadPublishRequest): Promise<void> {
    try {
      if (this.options.stopped()) return;
      let result: ThreadPublishResult;
      try { result = await this.options.publish(this.options.input(request)); }
      catch { result = { ok: false, reason: 'git_error' }; }
      // The publish and the PR step are both pending operations: a cancel or a halt that landed during either one owns
      // the stream, so this publication writes its line only while the run still accepts it.
      if (this.options.stopped()) return;
      const prBody = result.ok ? request.prBody : undefined;
      let pr: ThreadPublishedPr | undefined;
      if (prBody !== undefined) {
        const outcome = await runThreadPrStep(() => this.options.publishPullRequest(prBody));
        // A cancelled or halted run (or a step that stopped) writes neither the published line nor publish_failed: the
        // publication it would report was interrupted, and its PR step has no verdict to give.
        if (outcome.kind === 'stopped' || this.options.cancelled()) return;
        pr = outcome.pr;
      }
      const writer = this.options.writer();
      if (writer === null) return;
      // A PR that failed is still a successful local publication: its error rides on the `published` line.
      if (result.ok) writer.published(pr === undefined ? result : { ...result, pr });
      else writer.publishFailed(result.reason);
    } finally {
      this.pending = null;
      if (!this.options.stopped()) this.options.armIdle();
    }
  }
}

/** The `THREAD_PUBLISH` payload: `{}`, or `{ openPr: true, prBody }` with a body of 1..maxBodyChars characters. */
function readPublishRequest(payload: unknown): ThreadPublishRequest | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const value = payload as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.length === 0) return { reservePr: false };
  const { openPr, prBody } = value;
  if (keys.length !== 2 || !keys.includes('openPr') || !keys.includes('prBody') || openPr !== true) return null;
  if (typeof prBody !== 'string' || prBody.length < 1 || prBody.length > THREAD_PR_LIMITS.maxBodyChars) return null;
  return { reservePr: true, prBody };
}

export function publishInputMutex(mutex: Pick<RepoMutex, 'acquire'> & Partial<Pick<RepoMutex, 'isLocked'>>): Pick<RepoMutex, 'acquire' | 'isLocked'> {
  return { acquire: (key) => mutex.acquire(key), isLocked: (key) => mutex.isLocked ? mutex.isLocked(key) : false };
}

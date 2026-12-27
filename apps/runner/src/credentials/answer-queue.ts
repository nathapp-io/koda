import type { Sleep } from '../time';

interface Waiter<Answer> {
  readonly answered: Promise<Answer>;
  readonly settle: (answer: Answer) => void;
  /** The callers that share this wait. */
  readonly holders: number;
  /** A sync has carried the request: only then may an answer settle it. */
  readonly carried: boolean;
}

interface Slot<Entry, Answer> {
  readonly entry: Entry;
  readonly waiters: readonly Waiter<Answer>[];
}

function newWaiter<Answer>(): Waiter<Answer> {
  let settle: (answer: Answer) => void = () => undefined;
  const answered = new Promise<Answer>((resolve) => { settle = resolve; });
  return { answered, settle, holders: 1, carried: false };
}

/**
 * The requests waiting on the sync loop, one per key. No answer is kept: it goes to the promise the waiter holds.
 */
export class AnswerQueue<Entry, Answer> {
  private slots: ReadonlyMap<string, Slot<Entry, Answer>> = new Map();
  private listeners: ReadonlyArray<() => void> = [];

  constructor(private readonly keyOf: (entry: Entry) => string) {}

  /** Called when a request is queued, so the sync loop can end an idle poll and ask at once. */
  onNeed(listener: () => void): () => void {
    this.listeners = [...this.listeners, listener];
    return () => { this.listeners = this.listeners.filter((other) => other !== listener); };
  }

  /** Queue a request. Wants made before the next sync share it; one made after it gets an answer of its own. */
  want(entry: Entry): Promise<Answer> {
    const slot = this.slots.get(this.keyOf(entry)) ?? { entry, waiters: [] };
    const queued = slot.waiters.find((waiter) => !waiter.carried);
    if (queued) {
      this.store(slot.entry, slot.waiters.map((waiter) => (waiter === queued ? { ...waiter, holders: waiter.holders + 1 } : waiter)));
      return queued.answered;
    }
    const waiter = newWaiter<Answer>();
    this.store(slot.entry, [...slot.waiters, waiter]);
    for (const listener of this.listeners) listener();
    return waiter.answered;
  }

  /** A caller stops waiting on `answered`; the request goes once nobody is left waiting for it. */
  withdraw(entry: Entry, answered: Promise<Answer>): void {
    const slot = this.slots.get(this.keyOf(entry));
    if (!slot) return;
    this.store(slot.entry, slot.waiters
      .map((waiter) => (waiter.answered === answered ? { ...waiter, holders: waiter.holders - 1 } : waiter))
      .filter((waiter) => waiter.holders > 0));
  }

  /** The queued requests, oldest key first. */
  entries(): Entry[] {
    return [...this.slots.values()].map((slot) => slot.entry);
  }

  /** Marks what a sync is about to carry; after a sync that failed it simply goes out again. */
  carry(entries: readonly Entry[]): void {
    for (const entry of entries) {
      const slot = this.slots.get(this.keyOf(entry));
      if (slot) this.store(slot.entry, slot.waiters.map((waiter) => ({ ...waiter, carried: true })));
    }
  }

  /** Answers the waiters a sync carried; a want made since stays queued. */
  settle(entry: Entry, answer: Answer): void {
    const slot = this.slots.get(this.keyOf(entry));
    if (!slot) return;
    for (const waiter of slot.waiters) if (waiter.carried) waiter.settle(answer);
    this.store(slot.entry, slot.waiters.filter((waiter) => !waiter.carried));
  }

  /** Answers every waiter, carried or not, and forgets the request. */
  drop(entry: Entry, answer: Answer): void {
    const slot = this.slots.get(this.keyOf(entry));
    if (!slot) return;
    for (const waiter of slot.waiters) waiter.settle(answer);
    this.store(slot.entry, []);
  }

  private store(entry: Entry, waiters: readonly Waiter<Answer>[]): void {
    const next = new Map(this.slots);
    const key = this.keyOf(entry);
    if (waiters.length === 0) next.delete(key);
    else next.set(key, { entry, waiters });
    this.slots = next;
  }
}

export interface AnswerWait<Answer> {
  readonly want: () => Promise<Answer>;
  readonly withdraw: (answered: Promise<Answer>) => void;
  /** What a wait that ends without an answer says. */
  readonly failed: (reason: 'cancelled' | 'timeout') => Answer;
  /** True once the wait must end, whatever has arrived. */
  readonly cancelled: () => boolean;
  readonly waitMs: number;
  readonly pollMs: number;
  readonly nowMs: () => number;
  readonly sleep: Sleep;
}

/** Waits for the sync loop to answer one request; a caller that stops waiting takes its request back. */
export async function awaitAnswer<Answer extends object>(wait: AnswerWait<Answer>): Promise<Answer> {
  const { failed, cancelled, waitMs, pollMs, nowMs, sleep } = wait;
  if (cancelled()) return failed('cancelled');
  const deadline = nowMs() + waitMs;
  const answered = wait.want();
  const giveUp = (reason: 'cancelled' | 'timeout'): Answer => {
    wait.withdraw(answered);
    return failed(reason);
  };
  for (;;) {
    const tick = Math.max(0, Math.min(pollMs, deadline - nowMs()));
    const answer = await Promise.race([answered, sleep(tick).then((): null => null)]);
    if (cancelled()) return giveUp('cancelled');
    if (answer !== null) return answer;
    if (nowMs() >= deadline) return giveUp('timeout');
  }
}

import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import { ReviewDispatchLimiter, reviewSleep } from './review-dispatch-limiter';

/** US-003: the window is a setting now, so the spec states the one it counts over instead of importing it. */
const DISPATCH_WINDOW_MS = 60_000;

const NOW = new Date('2026-12-04T10:00:00.000Z');
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);

const build = (maxDispatch = 10) =>
  new ReviewDispatchLimiter(testFleetConfig({ prReviewMaxDispatch: maxDispatch, prReviewDispatchWindowMs: DISPATCH_WINDOW_MS }));

describe('ReviewDispatchLimiter', () => {
  it('AC-5: counts the attempts of the last minute against the shared budget', () => {
    const limiter = build(10);
    for (let attempt = 0; attempt < 4; attempt += 1) limiter.record(ago(30_000));

    expect(limiter.remaining(NOW)).toBe(6);
  });

  it('AC-6: an attempt a whole window old no longer counts', () => {
    const limiter = build(10);
    for (let attempt = 0; attempt < 10; attempt += 1) limiter.record(ago(DISPATCH_WINDOW_MS));

    expect(limiter.remaining(NOW)).toBe(10);
  });

  it('counts an attempt recorded a millisecond inside the window', () => {
    const limiter = build(10);
    for (let attempt = 0; attempt < 3; attempt += 1) limiter.record(ago(DISPATCH_WINDOW_MS - 1));

    expect(limiter.remaining(NOW)).toBe(7);
  });

  it('prunes expired entries when an attempt is recorded, so a quiet minute refills the budget', () => {
    const limiter = build(2);
    limiter.record(ago(120_000));
    limiter.record(ago(120_000));

    limiter.record(NOW);

    expect(limiter.remaining(NOW)).toBe(1);
  });

  it('never answers a negative budget', () => {
    const limiter = build(1);
    limiter.record(NOW);
    limiter.record(NOW);

    expect(limiter.remaining(NOW)).toBe(0);
  });

  it('keeps the same answer for a pass that reads the budget before making an attempt', () => {
    const limiter = build(3);
    limiter.record(ago(1_000));

    expect(limiter.remaining(NOW)).toBe(2);
    limiter.record(NOW);
    expect(limiter.remaining(NOW)).toBe(1);
  });

  it('F1: record reserves an attempt and answers whether the window could take it', () => {
    const limiter = build(1);

    expect(limiter.record(NOW)).toBe(true);
    expect(limiter.record(NOW)).toBe(false);
    expect(limiter.remaining(NOW)).toBe(0);
  });

  it('F1: a refused attempt is not stored, so a later window is not over-counted', () => {
    const limiter = build(2);
    expect(limiter.record(NOW)).toBe(true);
    expect(limiter.record(NOW)).toBe(true);
    expect(limiter.record(NOW)).toBe(false);

    // The refused call left no entry behind: once these two age out the whole budget is back.
    expect(limiter.remaining(new Date(NOW.getTime() + DISPATCH_WINDOW_MS))).toBe(2);
  });

  it('F1: admits at most prReviewMaxDispatch attempts however many callers ask at once', () => {
    const limiter = build(3);

    const admitted = Array.from({ length: 10 }, () => limiter.record(NOW));

    expect(admitted.filter(Boolean)).toHaveLength(3);
  });
});

describe('reviewSleep', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('resolves after the given delay', async () => {
    vi.useFakeTimers();

    const slept = reviewSleep(10_000);
    await vi.advanceTimersByTimeAsync(9_999);
    let resolved = false;
    void slept.then(() => { resolved = true; });
    await Promise.resolve();
    expect(resolved).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(slept).resolves.toBeUndefined();
  });

  /**
   * US-009 (REVIEW-MEM-1) AC-10: the wait is what the pass is doing when the application shuts down, so it has to
   * end on the signal instead of running out its 10 s.
   */
  it('AC-10: an aborted signal resolves the wait within one tick, and clears the timer', async () => {
    const controller = new AbortController();
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const slept = reviewSleep(10_000, controller.signal);
    let resolved = false;
    void slept.then(() => { resolved = true; });
    await Promise.resolve();
    expect(resolved).toBe(false);

    controller.abort();
    await Promise.resolve();

    expect(resolved).toBe(true);
    await expect(slept).resolves.toBeUndefined();
    expect(clear).toHaveBeenCalledWith(expect.anything());
  });

  it('AC-10: a signal that is already aborted answers at once', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(reviewSleep(10_000, controller.signal)).resolves.toBeUndefined();
  });

  /** AC-10: the listener is taken off however the wait settles, so a reused signal does not collect them. */
  it('AC-10: removes its abort listener when the wait settles, and when the signal ends it', async () => {
    const aborted = new AbortController();
    const abortedListener = vi.spyOn(aborted.signal, 'removeEventListener');
    const abortedSleep = reviewSleep(10_000, aborted.signal);
    aborted.abort();
    await abortedSleep;
    expect(abortedListener).toHaveBeenCalledWith('abort', expect.any(Function));

    vi.useFakeTimers();
    const elapsed = new AbortController();
    const elapsedListener = vi.spyOn(elapsed.signal, 'removeEventListener');
    const elapsedSleep = reviewSleep(10_000, elapsed.signal);
    await vi.advanceTimersByTimeAsync(10_000);
    await elapsedSleep;
    expect(elapsedListener).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  /**
   * US-009 AC-11: the timer a re-list waits on must not be a reason the process stays alive — an unref'd timer
   * lets a shutting-down API exit instead of waiting out a re-list nobody wants any more.
   */
  it('AC-11: the timer it creates does not hold the process open', () => {
    const setTimer = vi.spyOn(globalThis, 'setTimeout');
    const slept = reviewSleep(10_000);

    const timer = setTimer.mock.results[0]?.value as { hasRef: () => boolean };
    expect(typeof timer.hasRef).toBe('function');
    expect(timer.hasRef()).toBe(false);

    // Nothing waits for this sleep: clear the timer rather than leave it for the rest of the file.
    clearTimeout(timer as unknown as ReturnType<typeof setTimeout>);
    void slept;
  });
});

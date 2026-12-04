import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import { DISPATCH_WINDOW_MS, ReviewDispatchLimiter, reviewSleep } from './review-dispatch-limiter';

const NOW = new Date('2026-12-04T10:00:00.000Z');
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);

const build = (maxDispatch = 10) => new ReviewDispatchLimiter(testFleetConfig({ prReviewMaxDispatch: maxDispatch }));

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
});

describe('reviewSleep', () => {
  afterEach(() => {
    vi.useRealTimers();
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
});

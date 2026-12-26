import { CI_SYNC_REQUEST_WINDOW_MS, CiSyncWindow } from './ci-sync-window';

describe('CiSyncWindow', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('takes one request per secret every 30 seconds, answering 429 in between', () => {
    const window = new CiSyncWindow();
    window.take('a');

    vi.advanceTimersByTime(CI_SYNC_REQUEST_WINDOW_MS - 1);
    expect(() => window.take('a')).toThrow(expect.objectContaining({ prefix: 'fleet.secrets.syncTooSoon' }));
    expect(() => window.take('b')).not.toThrow();
    vi.advanceTimersByTime(1);
    expect(() => window.take('a')).not.toThrow();
    expect(CI_SYNC_REQUEST_WINDOW_MS).toBe(30_000);
  });

  it('opens again for a released secret', () => {
    const window = new CiSyncWindow();
    window.take('a');

    window.release('a');

    expect(() => window.take('a')).not.toThrow();
  });
});

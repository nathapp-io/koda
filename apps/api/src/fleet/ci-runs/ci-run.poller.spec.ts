import type { IFleetConfig } from '../../config/fleet.config';
import type { ICiRunRepository, WatchedCiRepo } from './ci-run.domain';
import { CiRunPoller } from './ci-run.poller';

type PollerConfig = Pick<IFleetConfig, 'sweepEnabled' | 'ciPollSec'>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('CiRunPoller', () => {
  let repo: { listWatchedRepos: ReturnType<typeof vi.fn>; pruneCleared: ReturnType<typeof vi.fn> };
  let config: PollerConfig;
  let poller: CiRunPoller;

  const build = (over: Partial<PollerConfig> = {}): CiRunPoller => new CiRunPoller(
    repo as unknown as ICiRunRepository,
    {} as never,
    {} as never,
    { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) } as never,
    { ...config, ...over },
  );

  beforeEach(() => {
    vi.useFakeTimers();
    repo = {
      listWatchedRepos: vi.fn(async (): Promise<WatchedCiRepo[]> => []),
      pruneCleared: vi.fn(async () => 0),
    };
    config = { sweepEnabled: true, ciPollSec: 7 };
    poller = build();
  });

  afterEach(() => {
    poller.onModuleDestroy();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('AC-10: polls once every ciPollSec seconds while sweepEnabled is true', async () => {
    const poll = vi.spyOn(poller, 'poll');
    poller.onModuleInit();

    await vi.advanceTimersByTimeAsync(6_999);
    expect(poll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(poll).toHaveBeenCalledWith(expect.any(Date));
    await vi.advanceTimersByTimeAsync(7_000);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('AC-11: starts no timer when sweepEnabled is false', async () => {
    poller = build({ sweepEnabled: false });
    const poll = vi.spyOn(poller, 'poll');

    poller.onModuleInit();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(poll).not.toHaveBeenCalled();
  });

  it('AC-12: a second tick during a running pass does not list the watched repositories again', async () => {
    const slow = deferred<WatchedCiRepo[]>();
    repo.listWatchedRepos.mockReturnValueOnce(slow.promise);

    const first = poller.poll(new Date());
    await poller.poll(new Date());
    expect(repo.listWatchedRepos).toHaveBeenCalledTimes(1);

    slow.resolve([]);
    await first;
    await poller.poll(new Date());
    expect(repo.listWatchedRepos).toHaveBeenCalledTimes(2);
  });

  it('onModuleDestroy clears the scheduled interval', async () => {
    const poll = vi.spyOn(poller, 'poll');
    poller.onModuleInit();
    poller.onModuleDestroy();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(poll).not.toHaveBeenCalled();
  });
});

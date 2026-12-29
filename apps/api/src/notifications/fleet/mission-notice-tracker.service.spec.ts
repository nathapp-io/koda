import { MissionNoticeTracker, noticeOver, type MissionFacts, type TrackedNotice } from './mission-notice-tracker.service';

const notice = (over: Partial<TrackedNotice> = {}): TrackedNotice => ({
  id: 'n1', missionId: 'm1', kind: 'items', itemIds: [], ...over,
});
const facts = (state: MissionFacts['state'], openItemIds: string[] = []): MissionFacts => ({ state, openItemIds });

describe('noticeOver', () => {
  it('AC-1: an items notice is over only when none of its items is open, though the mission has another open item', () => {
    const n = notice({ kind: 'items', itemIds: ['i1', 'i2'] });
    expect(noticeOver(n, facts('RUNNING', ['i2', 'other']))).toBe(false);
    expect(noticeOver(n, facts('RUNNING', ['other']))).toBe(true);
  });

  it('AC-2: a paused notice is over when the mission is not paused', () => {
    const n = notice({ kind: 'paused' });
    expect(noticeOver(n, facts('PAUSED'))).toBe(false);
    expect(noticeOver(n, facts('RUNNING'))).toBe(true);
  });

  it('AC-3: a budget notice is over only when the mission has ended', () => {
    const n = notice({ kind: 'budget' });
    expect(noticeOver(n, facts('RUNNING'))).toBe(false);
    expect(noticeOver(n, facts('PAUSED'))).toBe(false);
    expect(noticeOver(n, facts('STOPPED'))).toBe(true);
    expect(noticeOver(n, facts('COMPLETED'))).toBe(true);
  });

  it('AC-4: an items notice without item ids is over only when the mission has ended', () => {
    const n = notice({ kind: 'items', itemIds: [] });
    expect(noticeOver(n, facts('RUNNING', []))).toBe(false);
    expect(noticeOver(n, facts('STOPPED'))).toBe(true);
  });
});

describe('MissionNoticeTracker', () => {
  const repo = {
    open: vi.fn(async () => undefined),
    findOpen: vi.fn(async (): Promise<TrackedNotice[]> => []),
    close: vi.fn(async (): Promise<string[]> => []),
    isClosed: vi.fn(async () => false),
  };
  const notifications = { resolveBySource: vi.fn(async () => 0) };
  const tracker = new MissionNoticeTracker(repo as never, notifications as never);

  beforeEach(() => {
    repo.open.mockReset().mockResolvedValue(undefined);
    repo.findOpen.mockReset().mockResolvedValue([]);
    repo.close.mockReset().mockResolvedValue([]);
    repo.isClosed.mockReset().mockResolvedValue(false);
    notifications.resolveBySource.mockReset().mockResolvedValue(0);
  });

  it('closeOver closes only the open rows that are over, then resolves their notifications, and answers the count', async () => {
    const open = [
      notice({ id: 'closed', kind: 'paused' }),
      notice({ id: 'stays', kind: 'budget' }),
    ];
    repo.findOpen.mockResolvedValueOnce(open);
    repo.close.mockResolvedValueOnce(['closed']);
    notifications.resolveBySource.mockResolvedValueOnce(1);
    const now = new Date('2027-01-01T00:00:00.000Z');

    expect(await tracker.closeOver('m1', facts('RUNNING'), now)).toBe(1);
    expect(repo.findOpen).toHaveBeenCalledExactlyOnceWith('m1');
    expect(repo.close).toHaveBeenCalledExactlyOnceWith(['closed'], now);
    expect(notifications.resolveBySource).toHaveBeenCalledExactlyOnceWith('fleet_mission', ['closed'], now);
  });

  it('closeOver resolves nothing and closes nothing when no row is over', async () => {
    repo.findOpen.mockResolvedValueOnce([notice({ id: 'stays', kind: 'budget' })]);
    expect(await tracker.closeOver('m1', facts('RUNNING'), new Date())).toBe(0);
    expect(repo.close).not.toHaveBeenCalled();
    expect(notifications.resolveBySource).not.toHaveBeenCalled();
  });

  it('isClosed delegates to the repository read', async () => {
    repo.isClosed.mockResolvedValueOnce(true);
    expect(await tracker.isClosed('n1')).toBe(true);
    expect(repo.isClosed).toHaveBeenCalledExactlyOnceWith('n1');
  });
});

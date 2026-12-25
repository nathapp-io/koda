import { FleetCommandType, FleetJobState } from '../../common/enums';
import { mockSetOf } from '../mocks/mock-set';
import type { PlacementRunnerRow } from './domain/fleet-job.domain';
import { PlacementService } from './placement.service';

/**
 * mock-publish: the ASSIGN of a PUBLISH turn carries the thread's approved mock set for a runner with `threadMocks`,
 * and the turn records what this assignment sent. Fake collaborators, no database.
 */
const NOW = new Date('2026-10-17T12:00:00.000Z');
const APPROVED = [{ id: 'm1', slug: 'inbox', version: 1, sha256: 'a'.repeat(64), bytes: 10 }];

function fixture(opts: { action?: 'SESSION' | 'PUBLISH' | 'DISCARD'; capable?: boolean; approved?: typeof APPROVED; publishedMockSetSha256?: string | null } = {}) {
  const action = opts.action ?? 'PUBLISH';
  const runner = {
    id: 'r1', name: 'box-1', enabled: true, lastSeenAt: new Date(NOW.getTime() - 1_000), bootedAt: NOW, labels: [],
    capacity: 1, bootId: 'boot-1', protocolVersion: 4, threadCapacity: 2,
    capabilities: {
      nax: { version: '0.83.0', protocols: ['native'] }, sandbox: { available: true, probedAt: NOW.toISOString() },
      profiles: {}, credentials: [], tools: { git: true, gh: true, glab: true }, executors: ['host'],
      threadBackends: { native: ['m1'], acp: [] }, threadWrite: true, ...(opts.capable ?? true ? { threadMocks: true } : {}),
    },
  } as unknown as PlacementRunnerRow;
  const job = {
    id: 'j1', projectId: 'p1', repoId: 'repo1', command: 'THREAD', state: FleetJobState.QUEUED, pinnedRunnerId: null,
    selectorLabels: [], profiles: [], bashMode: 'raw', threadId: 't1', feature: 'thread-t1', ref: 'trunk',
    maxCostUsd: '5', planFrom: null, approvalTimeoutSec: 600, leaseEpoch: 0,
  };
  const repo = {
    findRepo: vi.fn(async () => ({ id: 'repo1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'trunk', githubInstallationId: null })),
    lockById: vi.fn(async () => job),
    findPlacementRunners: vi.fn(async () => [runner]),
    lockRunners: vi.fn(async () => ['r1']),
    findActiveLoads: vi.fn(async () => []),
    findThreadAssign: vi.fn(async () => ({
      threadId: 't1', action, kind: 'REPO' as const, feature: 'auth', resume: false, instructions: 'go',
      backend: { kind: 'native', model: 'm1' }, skills: [], initialMessage: null,
    })),
    findPublishMockSource: vi.fn(async () => ({ approved: opts.approved ?? APPROVED, publishedMockSetSha256: opts.publishedMockSetSha256 ?? null })),
    recordTurnMockSet: vi.fn(async () => undefined),
    createCommand: vi.fn(async () => ({})),
    casAssign: vi.fn(async () => 3),
    findById: vi.fn(async () => job),
    pinThreadRunner: vi.fn(async () => undefined),
  };
  const service = new PlacementService(
    repo as never, { record: vi.fn(async () => ({ live: {} })) } as never, { publish: vi.fn() } as never,
    { notify: vi.fn() } as never, { snapshot: vi.fn(async () => ({ runnerPaused: () => false, match: () => null })) } as never,
    { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) } as never,
    { threadsEnabled: true, runnerOfflineSec: 90 } as never,
    { githubApiUrl: 'https://api.github.com', gitlabApiUrl: 'https://gitlab.com/api/v4' } as never, {} as never, {} as never,
    { hasAny: vi.fn(async () => new Set<string>()) } as never,
  );
  const assignThread = async (): Promise<Record<string, unknown>> => {
    await service.placeJob('j1', NOW);
    const calls = repo.createCommand.mock.calls as unknown as Array<[{ type: FleetCommandType; payload: { thread: Record<string, unknown> } }]>;
    return calls[0][0].payload.thread;
  };
  return { repo, assignThread };
}

describe('PlacementService ASSIGN mock set (mock-publish)', () => {
  const set = mockSetOf(APPROVED);

  it('carries the set and records it as sent under this lease', async () => {
    const { repo, assignThread } = fixture();
    expect(await assignThread()).toMatchObject({ mocks: set });
    expect(repo.recordTurnMockSet).toHaveBeenCalledWith('j1', { leaseEpoch: 3, sha256: set.sha256, sent: true });
  });

  it('sends no mocks key to a runner without threadMocks and records the digest as not sent', async () => {
    const { repo, assignThread } = fixture({ capable: false });
    expect(await assignThread()).not.toHaveProperty('mocks');
    expect(repo.recordTurnMockSet).toHaveBeenCalledWith('j1', { leaseEpoch: 3, sha256: set.sha256, sent: false });
  });

  it('carries the empty set to a worktree that published one before', async () => {
    const { assignThread } = fixture({ approved: [], publishedMockSetSha256: 'b'.repeat(64) });
    expect(await assignThread()).toMatchObject({ mocks: { mocks: [] } });
  });

  it('carries nothing for a thread with no mocks, and clears what an earlier assignment recorded', async () => {
    const { repo, assignThread } = fixture({ approved: [] });
    expect(await assignThread()).not.toHaveProperty('mocks');
    expect(repo.recordTurnMockSet).toHaveBeenCalledWith('j1', { leaseEpoch: 3, sha256: null, sent: false });
  });

  it.each(['SESSION', 'DISCARD'] as const)('reads and records no mocks for a %s turn', async (action) => {
    const { repo, assignThread } = fixture({ action });
    expect(await assignThread()).not.toHaveProperty('mocks');
    expect(repo.findPublishMockSource).not.toHaveBeenCalled();
    expect(repo.recordTurnMockSet).not.toHaveBeenCalled();
  });
});

import { Logger } from '@nestjs/common';
import type { ThreadAssign } from '../common/thread-jobs';
import type { RunnerCapabilities } from '../common/protocol';
import { FleetCommandType, FleetJobState } from '../../common/enums';
import type { PlacementRunnerRow } from './domain/fleet-job.domain';
import { PlacementService } from './placement.service';
import { canAttachThreadMcp, withThreadMcp } from './thread-mcp-assign';

const docs = {
  id: 'docs', url: 'https://docs.example/mcp', headers: { 'X-Org': 'koda' }, tokenHeader: 'Authorization',
  tokenScheme: 'bearer' as const, allowedTools: null, timeoutMs: 30_000, instructions: null,
  approvedTools: { search: '0123456789abcdef' }, readOnlyTools: ['search'],
};
const thread = (over: Partial<ThreadAssign> = {}): ThreadAssign => ({
  threadId: 't1', action: 'SESSION', kind: 'REPO', mode: 'read', feature: 'auth', resume: false,
  instructions: 'go', backend: { kind: 'native', model: 'm1' }, skills: [], initialMessage: null,
  ...over,
});
const caps = (over: Partial<RunnerCapabilities> = {}): RunnerCapabilities => ({
  nax: { version: '1.0.0', protocols: ['native'] },
  sandbox: { available: true, probedAt: '2026-12-01T00:00:00.000Z' },
  profiles: {}, credentials: [], tools: { git: true, gh: true, glab: true }, executors: ['host'],
  threadBackends: { native: ['m1'], acp: ['claude'] }, threadMcp: true,
  ...over,
} as RunnerCapabilities);

describe('thread MCP assignment helpers (US-007)', () => {
  it('AC-1: allows a native SESSION REPO thread with threadMcp capability', () => {
    expect(canAttachThreadMcp(thread(), caps())).toBe(true);
  });

  it('AC-2: allows a native SESSION WORKSPACE thread with threadMcp capability', () => {
    expect(canAttachThreadMcp(thread({ kind: 'WORKSPACE' }), caps())).toBe(true);
  });

  it('AC-3: rejects an ACP backend', () => {
    expect(canAttachThreadMcp(thread({ backend: { kind: 'acp', agent: 'claude' } }), caps())).toBe(false);
  });

  it('AC-4: rejects an action other than SESSION', () => {
    expect(canAttachThreadMcp(thread({ action: 'PUBLISH' }), caps())).toBe(false);
  });

  it('AC-5: rejects a runner without threadMcp', () => {
    expect(canAttachThreadMcp(thread(), caps({ threadMcp: undefined }))).toBe(false);
  });

  it('AC-6: attaches project MCP settings without adding any other fields', () => {
    expect(withThreadMcp(thread(), { servers: [docs], privateHosts: ['mcp.lan'] })).toEqual({
      ...thread(), mcp: { servers: [docs], privateHosts: ['mcp.lan'] },
    });
  });

  it('US-003 AC-1: includes SSE servers for a composer-capable runner', () => {
    const sse = { ...docs, id: 'sse-docs', transport: 'sse' as const };
    expect(withThreadMcp(thread(), { servers: [sse], privateHosts: [] }, caps({ threadMcpComposer: true }), vi.fn()).mcp?.servers.map((server) => server.id)).toContain('sse-docs');
  });

  it('US-003 AC-2: omits SSE but preserves HTTP for an older runner', () => {
    const sse = { ...docs, id: 'sse-docs', transport: 'sse' as const };
    expect(withThreadMcp(thread(), { servers: [docs, sse], privateHosts: [] }, caps(), vi.fn()).mcp?.servers.map((server) => server.id)).toEqual(['docs']);
  });

  it('US-003 AC-3: warns once with the omitted SSE server id and reason', () => {
    const warn = vi.fn();
    const sse = { ...docs, id: 'sse-docs', transport: 'sse' as const };
    withThreadMcp(thread(), { servers: [sse], privateHosts: [] }, caps(), warn);
    expect(warn).toHaveBeenCalledExactlyOnceWith('sse-docs', 'sse');
  });

  const oauthServer = { ...docs, id: 'oauth-docs', tokenHeader: null, auth: 'oauth' as const };

  it('AC-4: keeps OAuth servers when the runner advertises OAuth and composer', () => {
    expect(withThreadMcp(thread(), { servers: [oauthServer], privateHosts: [] }, caps({ threadMcpOAuth: true, threadMcpComposer: true })).mcp?.servers).toEqual([oauthServer]);
  });

  it('AC-5: drops OAuth servers when the runner lacks threadMcpOAuth', () => {
    const result = withThreadMcp(thread(), { servers: [oauthServer], privateHosts: [] }, caps({ threadMcpOAuth: undefined }));
    expect(result.mcp?.servers ?? []).toEqual([]);
  });

  it('AC-6: warns once with the dropped OAuth server id and reason', () => {
    const warn = vi.fn();
    withThreadMcp(thread(), { servers: [oauthServer], privateHosts: [] }, caps({ threadMcpOAuth: undefined }), warn);
    expect(warn).toHaveBeenCalledExactlyOnceWith('oauth-docs', 'oauth');
  });

  it('AC-7: reports SSE first when both composer and OAuth are unsupported', () => {
    const warn = vi.fn();
    const both = { ...oauthServer, transport: 'sse' as const };
    withThreadMcp(thread(), { servers: [both], privateHosts: [] }, caps({ threadMcpOAuth: undefined, threadMcpComposer: undefined }), warn);
    expect(warn).toHaveBeenCalledExactlyOnceWith('oauth-docs', 'sse');
  });

  it('AC-8: keeps a static server when the runner lacks threadMcpOAuth', () => {
    expect(withThreadMcp(thread(), { servers: [docs], privateHosts: [] }, caps({ threadMcpOAuth: undefined })).mcp?.servers).toEqual([docs]);
  });

  it('US-003 AC-4: does not attach an MCP block when only SSE is omitted for a REPO thread', () => {
    const sse = { ...docs, id: 'sse-docs', transport: 'sse' as const };
    const result = withThreadMcp(thread(), { servers: [sse], privateHosts: [] }, caps(), vi.fn());
    expect(result).not.toHaveProperty('mcp');
  });

  it('AC-7: leaves a thread without an MCP property when no enabled server exists', () => {
    const source = thread();
    expect(withThreadMcp(source, { servers: [], privateHosts: [] })).toBe(source);
    expect(withThreadMcp(source, { servers: [], privateHosts: [] })).not.toHaveProperty('mcp');
  });

  // Review B6 (this round): a REPO thread's own HTTP servers are admitted by the same allowlist, so the instance's
  // private hosts reach the runner even when the project has no server of its own.
  it('B6: carries the instance private hosts to a REPO thread with no project server', () => {
    expect(withThreadMcp(thread(), { servers: [], privateHosts: ['mcp.lan:443'] })).toEqual({
      ...thread(), mcp: { servers: [], privateHosts: ['mcp.lan:443'] },
    });
  });

  // An older API wrote no `kind`; absent means REPO, so the allowlist-only block reaches it.
  it('B6: treats an absent kind as REPO for the allowlist-only block', () => {
    const source = thread({ kind: undefined });
    expect(withThreadMcp(source, { servers: [], privateHosts: ['mcp.lan'] })).toEqual({
      ...source, mcp: { servers: [], privateHosts: ['mcp.lan'] },
    });
  });

  // Review B6 (this round): PROJECT and WORKSPACE threads read no repository configuration, so an allowlist-only
  // block would carry nothing they can use. The spec's rule — no enabled server leaves the thread unchanged — holds
  // for them.
  it.each(['PROJECT', 'WORKSPACE'] as const)('B6: leaves a %s thread without a block when no server is enabled', (kind) => {
    const source = thread({ kind });
    expect(withThreadMcp(source, { servers: [], privateHosts: ['mcp.lan:443'] })).toBe(source);
    expect(withThreadMcp(source, { servers: [], privateHosts: [] })).toBe(source);
  });

  // A project server is project configuration, so every kind carries it (with the allowlist beside it).
  it.each(['REPO', 'PROJECT', 'WORKSPACE', undefined] as const)('B6: a %s thread still carries an enabled server', (kind) => {
    expect(withThreadMcp(thread({ kind }), { servers: [docs], privateHosts: [] })).toEqual({
      ...thread({ kind }), mcp: { servers: [docs], privateHosts: [] },
    });
  });
});

/** A minimal in-memory placement fixture that reaches assign without a database. */
function placementFixture(threadAssign: ThreadAssign, capabilities: RunnerCapabilities) {
  const now = new Date('2026-12-01T00:00:00.000Z');
  const job = {
    id: 'j1', projectId: 'p1', repoId: 'repo1', ref: 'trunk', command: 'THREAD', feature: 'thread-t1',
    planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
    selectorLabels: [], pinnedRunnerId: null, requestedById: 'u1', queuedAt: now, assignedAt: null, startedAt: null,
    finishedAt: null, cancelRequestedAt: null, naxRunId: null, naxLogRunId: null, naxCostRunId: null, progress: null,
    currentStoryId: null, currentPhase: null, costSpentUsd: '0', costCarriedUsd: '0', firstStartedAt: null,
    cancelReason: null, scheduleId: null, coalescedCount: 0, scheduleCountedAt: null, lastHeartbeatAt: null,
    finishResult: null, escalationReason: null, exitCode: null, resultBranch: null, resultSha: null, resultPrUrl: null,
    wipPush: null, stories: null, storiesTruncated: false, postRun: null, workflow: null, configResult: null,
    threadId: 't1', eventSeq: 0, ackedRunnerSeq: 0, attributedAt: null, updatedAt: now,
    state: FleetJobState.QUEUED,
  };
  const runner = {
    id: 'r1', name: 'runner', enabled: true, lastSeenAt: now, bootedAt: now, labels: [], capacity: 1, bootId: 'boot',
    protocolVersion: 4, threadCapacity: 2, capabilities,
  } as PlacementRunnerRow;
  const repo = {
    findRepo: vi.fn(async () => ({ id: 'repo1', projectId: 'p1', provider: 'github' as const, owner: 'acme', name: 'app', defaultBranch: 'trunk', githubInstallationId: null })),
    lockById: vi.fn(async () => job), findPlacementRunners: vi.fn(async () => [runner]), lockRunners: vi.fn(async () => ['r1']),
    findActiveLoads: vi.fn(async () => []), findThreadAssign: vi.fn(async () => threadAssign),
    findProjectWeb: vi.fn(async () => null), findProjectMcp: vi.fn(async () => ({ servers: [docs], privateHosts: ['mcp.lan'] })),
    findRuleOverride: vi.fn(async () => null), casAssign: vi.fn(async () => 1), findById: vi.fn(async () => job),
    pinThreadRunner: vi.fn(async () => undefined), createCommand: vi.fn(async (value: unknown) => value),
  };
  const service = new PlacementService(
    repo as never, { record: vi.fn(async () => ({ live: {} })) } as never,
    { publish: vi.fn() } as never, { notify: vi.fn() } as never,
    { snapshot: vi.fn(async () => ({ runnerPaused: () => false, match: () => null })) } as never,
    { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) } as never,
    { threadsEnabled: true, runnerOfflineSec: 90 } as never,
    { githubApiUrl: 'https://api.github.com', gitlabApiUrl: 'https://gitlab.com/api/v4' } as never,
    {} as never, {} as never,
    { hasAny: vi.fn(async () => new Set<string>()) } as never,
  );
  return { service, repo, now };
}

describe('PlacementService thread MCP gate (US-007)', () => {
  /** The capability a thread of this kind needs before a runner may host it (placement-rules `threadCapabilityMisfit`). */
  const kindCaps = (kind: 'PROJECT' | 'WORKSPACE'): RunnerCapabilities =>
    kind === 'PROJECT' ? caps({ projectThreads: true }) : caps({ workspaceThreads: true });

  it('AC-12: does not read project MCP settings for an ACP THREAD assignment', async () => {
    const { service, repo, now } = placementFixture(
      thread({ backend: { kind: 'acp', agent: 'claude' } }),
      caps({ threadBackends: { native: ['m1'], acp: ['claude'] } }),
    );
    expect(await service.placeJob('j1', now)).toMatchObject({ assigned: true });
    expect(repo.findProjectMcp).not.toHaveBeenCalled();
  });

  it('AC-10: logs the existing SSE omission warning text', async () => {
    const logger = vi.spyOn(Logger.prototype, 'warn');
    logger.mockClear();
    // Branch fix M1: the spy is put back whether the assertions pass or throw — an assertion that fails must not leave
    // a Logger prototype spy installed for every later test in this worker.
    try {
      const sse = { ...docs, id: 'sse-docs', transport: 'sse' as const };
      const { service, repo, now } = placementFixture(thread(), caps());
      repo.findProjectMcp.mockResolvedValue({ servers: [sse], privateHosts: [] });
      await service.placeJob('j1', now);
      expect(logger).toHaveBeenCalledExactlyOnceWith('job j1 omitted SSE MCP server sse-docs: runner lacks threadMcpComposer');
    } finally {
      logger.mockRestore();
    }
  });

  it('AC-9: logs the OAuth omission warning for an eligible native session', async () => {
    const logger = vi.spyOn(Logger.prototype, 'warn');
    logger.mockClear();
    try {
      const oauth = { ...docs, id: 'oauth-docs', tokenHeader: null, auth: 'oauth' as const };
      const { service, repo, now } = placementFixture(thread(), caps({ threadMcpOAuth: undefined }));
      repo.findProjectMcp.mockResolvedValue({ servers: [oauth], privateHosts: [] });
      await service.placeJob('j1', now);
      expect(logger).toHaveBeenCalledExactlyOnceWith('job j1 omitted OAuth MCP server oauth-docs: runner lacks threadMcpOAuth');
    } finally {
      logger.mockRestore();
    }
  });

  it('attaches MCP only to an eligible native session assignment', async () => {
    const { service, repo, now } = placementFixture(thread(), caps());
    expect(await service.placeJob('j1', now)).toMatchObject({ assigned: true });
    expect(repo.createCommand).toHaveBeenCalledWith(expect.objectContaining({
      type: FleetCommandType.ASSIGN,
      payload: expect.objectContaining({ thread: expect.objectContaining({ mcp: { servers: [docs], privateHosts: ['mcp.lan'] } }) }),
    }));
    expect(repo.findProjectMcp).toHaveBeenCalledWith('p1');
  });

  // Review B6: a REPO thread's repository HTTP servers are admitted by the same allowlist, so the ASSIGN carries
  // the private hosts even when the project configured no server of its own.
  it('B6: writes an ASSIGN carrying the private hosts of a project with no MCP server', async () => {
    const { service, repo, now } = placementFixture(thread(), caps());
    repo.findProjectMcp.mockResolvedValue({ servers: [], privateHosts: ['mcp.lan'] });
    expect(await service.placeJob('j1', now)).toMatchObject({ assigned: true });
    expect(repo.createCommand).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ thread: expect.objectContaining({ mcp: { servers: [], privateHosts: ['mcp.lan'] } }) }),
    }));
  });

  // Review B6: a PROJECT/WORKSPACE thread reads no repository configuration, so an allowlist-only block would carry
  // nothing it can use and the ASSIGN leaves it off — while a project server still reaches it.
  it.each(['PROJECT', 'WORKSPACE'] as const)('B6: leaves thread.mcp off a %s ASSIGN when no server is enabled', async (kind) => {
    const { service, repo, now } = placementFixture(thread({ kind }), kindCaps(kind));
    repo.findProjectMcp.mockResolvedValue({ servers: [], privateHosts: ['mcp.lan'] });
    expect(await service.placeJob('j1', now)).toMatchObject({ assigned: true });
    const [command] = repo.createCommand.mock.calls[0] as [{ payload: { thread: Record<string, unknown> } }];
    expect(command.payload.thread).not.toHaveProperty('mcp');
  });

  it.each(['PROJECT', 'WORKSPACE'] as const)('B6: still attaches a project server to a %s ASSIGN', async (kind) => {
    const { service, repo, now } = placementFixture(thread({ kind }), kindCaps(kind));
    expect(await service.placeJob('j1', now)).toMatchObject({ assigned: true });
    const [command] = repo.createCommand.mock.calls[0] as [{ payload: { thread: { mcp?: unknown } } }];
    expect(command.payload.thread.mcp).toEqual({ servers: [docs], privateHosts: ['mcp.lan'] });
  });
});

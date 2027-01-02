import { AuditRecorder } from '../audit/audit-recorder.service';
import type { Mock, Mocked } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { currentContext, runWithActionContext, type ActionContext } from '../action-context/action-context';
import { VcsWebhookService, GitHubWebhookPayload, WebhookHandleResult } from './vcs-webhook.service';
import { VcsSyncService } from './vcs-sync.service';
import { VcsPrSyncService } from './vcs-pr-sync.service';
import { OutboxService as NathappOutboxService, OutboxEventInput } from '@nathapp/nestjs-outbox';
import { VcsLinkExtractorService } from './vcs-link-extractor.service';
import { VCS_CFG } from '../config/vcs.config';
import type { VcsConnectionWithProjectDomain } from './domain/vcs.domain';
import type { OutboxEventDomain } from '../outbox/domain/outbox-event.domain';
import { IVcsRepository, VCS_REPOSITORY } from './domain/vcs.repository';
import type { OutboxDedupQuery, PrStateWriteOutcome } from './domain/vcs.repository';
import { currentBookkeepingReason } from '../action-context/audit-coverage';

interface SharedEnqueuedEvent {
  type: string;
  eventId: string;
  projectId: string;
  status: string;
  createdAt: number;
}

function createMockVcsRepository(sharedEnqueuedEvents?: SharedEnqueuedEvent[]): Mocked<IVcsRepository> {
  return {
    findProjectById: vi.fn().mockResolvedValue(null),
    findVcsConnectionByProjectId: vi.fn().mockResolvedValue(null),
    findVcsConnectionByRepoId: vi.fn().mockResolvedValue(null),
    findVcsConnectionsByProjectId: vi.fn().mockResolvedValue([]),
    findVcsConnectionForRepo: vi.fn().mockResolvedValue(null),
    findProjectRepo: vi.fn().mockResolvedValue(null),
    findVcsConnectionById: vi.fn().mockResolvedValue(null),
    findVcsConnectionByProjectSlug: vi.fn().mockResolvedValue(null),
    findPollingConnections: vi.fn().mockResolvedValue([]),
    createVcsConnection: vi.fn(),
    updateVcsConnection: vi.fn(),
    updateVcsConnectionLastSynced: vi.fn(),
    deleteVcsConnection: vi.fn(),
    createVcsSyncLog: vi.fn(),
    findLatestSyncLogs: vi.fn().mockResolvedValue([]),
    deleteVcsConnectionById: vi.fn().mockResolvedValue(false),
    findExistingTicketByExternalId: vi.fn().mockResolvedValue(null),
    createTicketFromIssue: vi.fn(),
    findTicketWithProject: vi.fn().mockResolvedValue(null),
    findActiveTicketLinksWithPrs: vi.fn().mockResolvedValue([]),
    findTicketLinksForConnectionPr: vi.fn().mockResolvedValue([]),
    updateTicketLinkWithPrState: vi.fn().mockResolvedValue({ result: 'updated', previousState: null }),
    applyMergedPrTransition: vi.fn(),
    deactivateConnectionsForProject: vi.fn().mockResolvedValue([]),
    updateVcsConnectionById: vi.fn(),
    findPendingOutboxEvents: vi.fn().mockImplementation((query: OutboxDedupQuery) => {
      if (!sharedEnqueuedEvents) return Promise.resolve([]);
      const dedupWindowMs = 5 * 60 * 1000;
      const now = Date.now();
      const matches = sharedEnqueuedEvents.filter(
        (e) =>
          e.projectId === query.projectId &&
          e.type === query.eventType &&
          e.eventId === query.eventId &&
          now - e.createdAt < dedupWindowMs,
      );
      return Promise.resolve(matches.map((m) => ({ id: `existing-${m.eventId}` })));
    }),
  };
}

function createMockOutboxService(recordMock: Mock) {
  return {
    record: recordMock,
  };
}

function createMockSyncService() {
  return {
    filterByAllowedAuthors: vi.fn().mockReturnValue([]),
  };
}

function createMockPrSyncService() {
  return {
    applyMergedPr: vi.fn().mockResolvedValue('updated'),
  };
}

function createMockConnection(): VcsConnectionWithProjectDomain {
  return {
    fleetRepoId: null, fleetRepo: null,
    id: 'conn-1',
    projectId: 'project-1',
    provider: 'github',
    repoOwner: 'owner',
    repoName: 'repo',
    encryptedToken: 'enc-token',
    syncMode: 'webhook',
    allowedAuthors: '[]',
    pollingIntervalMs: 600000,
    webhookSecret: 'secret',
    lastSyncedAt: null,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    project: {
      id: 'project-1',
      key: 'TEST',
      slug: 'test-project',
    },
  };
}

function createPushPayload(overrides?: Partial<GitHubWebhookPayload>): GitHubWebhookPayload {
  return {
    action: '',
    repository: {
      id: 12345,
      full_name: 'owner/repo',
      name: 'repo',
      owner: { login: 'owner', id: 1 },
    },
    ref: 'refs/heads/main',
    commits: [
      {
        id: 'abc123def456',
        message: 'fix: resolve bug in component',
        timestamp: '2024-01-01T00:00:00Z',
        author: { name: 'Dev', email: 'dev@example.com', username: 'dev' },
        added: ['src/new.ts'],
        removed: [],
        modified: ['src/updated.ts'],
      },
    ],
    sender: { id: 1, login: 'dev', type: 'User' },
    ...overrides,
  };
}

function resolveOutboxEvent(overrides?: Partial<OutboxEventDomain>): OutboxEventDomain {
  return {
    id: 'outbox-evt-1',
    projectId: 'project-1',
    type: 'code_commit',
    eventId: 'abc123def456',
    payload: JSON.stringify({}),
    headers: null,
    status: 'pending',
    attempts: 0,
    nextAttemptAt: new Date(),
    leaseUntil: null,
    owner: null,
    lastError: null,
    publishedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function buildTestingModule(
  recordMock: Mock,
  sharedEnqueuedEvents?: SharedEnqueuedEvent[],
  repo: IVcsRepository = createMockVcsRepository(sharedEnqueuedEvents),
) {
  return Test.createTestingModule({
    providers: [
      VcsWebhookService,
      { provide: VCS_REPOSITORY, useValue: repo },
      { provide: VcsSyncService, useValue: createMockSyncService() },
      { provide: VcsPrSyncService, useValue: createMockPrSyncService() },
      { provide: NathappOutboxService, useValue: createMockOutboxService(recordMock) },
      { provide: VCS_CFG, useValue: { encryptionKey: 'test-key', defaultPollingIntervalMs: 600000, githubApiUrl: 'https://api.github.com' } },
      { provide: AuditRecorder, useValue: { audited: async (fn: () => Promise<unknown>, entriesOf: (result: unknown) => unknown) => { const result = await fn(); entriesOf(result); return result; }, record: vi.fn() } },
      { provide: VcsLinkExtractorService, useValue: { extractLinksFromPr: vi.fn() } },
    ],
  }).compile();
}

describe('VcsWebhookService', () => {
  describe('handlePush (via handleWebhook)', () => {
    let service: VcsWebhookService;
    let mockRecord: Mock<(...args: [OutboxEventInput]) => Promise<OutboxEventDomain>>;

    beforeEach(async () => {
      mockRecord = vi.fn().mockResolvedValue(resolveOutboxEvent());
      const module: TestingModule = await buildTestingModule(mockRecord);
      service = module.get<VcsWebhookService>(VcsWebhookService);
    });

    it('should record each code_commit outbox event inside its bookkeeping reason', async () => {
      let reason: string | undefined;
      mockRecord.mockImplementation(async () => {
        reason = currentBookkeepingReason();
        return resolveOutboxEvent();
      });
      const connection = createMockConnection();
      const payload = createPushPayload({
        commits: [
          { id: 'commit-a', message: 'fix', timestamp: 't', author: { name: 'n', email: 'e' }, added: [], removed: [], modified: [] },
          { id: 'commit-b', message: 'feat', timestamp: 't', author: { name: 'n', email: 'e' }, added: [], removed: [], modified: [] },
        ],
      });

      await service.handleWebhook(connection, 'push', payload);

      expect(mockRecord).toHaveBeenCalledTimes(2);
      expect(reason).toBe('vcs.push-outbox');
      expect(mockRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'code_commit',
          payload: expect.objectContaining({
            repoId: 'owner/repo',
            commitHash: 'commit-a',
            ref: 'refs/heads/main',
          }),
          metadata: { projectId: connection.projectId, eventId: 'commit-a' },
        }),
      );
      expect(mockRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'code_commit',
          payload: expect.objectContaining({
            repoId: 'owner/repo',
            commitHash: 'commit-b',
            ref: 'refs/heads/main',
          }),
          metadata: { projectId: connection.projectId, eventId: 'commit-b' },
        }),
      );
    });

    it('records removedFiles (and keeps them in changedFiles) when a commit deletes files', async () => {
      const connection = createMockConnection();
      const payload = createPushPayload({
        commits: [
          { id: 'commit-rm', message: 'chore: drop module', timestamp: 't', author: { name: 'n', email: 'e' }, added: [], removed: ['src/gone.ts'], modified: [] },
        ],
      });

      await service.handleWebhook(connection, 'push', payload);

      expect(mockRecord).toHaveBeenCalledTimes(1);
      expect(mockRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'code_commit',
          payload: expect.objectContaining({
            repoId: 'owner/repo',
            commitHash: 'commit-rm',
            ref: 'refs/heads/main',
            changedFiles: expect.arrayContaining(['src/gone.ts']),
            removedFiles: ['src/gone.ts'],
          }),
        }),
      );
    });

    it('should skip commits within the 5-minute deduplication window', async () => {
      const connection = createMockConnection();
      const payload = createPushPayload({
        commits: [
          { id: 'commit-dup', message: 'm', timestamp: 't', author: { name: 'n', email: 'e' }, added: [], removed: [], modified: [] },
        ],
      });

      // First push — records
      await service.handleWebhook(connection, 'push', payload);
      expect(mockRecord).toHaveBeenCalledTimes(1);

      // Second push within dedup window — should skip
      await service.handleWebhook(connection, 'push', payload);
      expect(mockRecord).toHaveBeenCalledTimes(1); // still 1
    });

    it('should NOT record when DB dedup check throws — must not create duplicates when DB is unavailable', async () => {
      const connection = createMockConnection();
      const payload = createPushPayload({
        commits: [
          { id: 'commit-db-down', message: 'm', timestamp: 't', author: { name: 'n', email: 'e' }, added: [], removed: [], modified: [] },
        ],
      });

      // Simulate DB dedup check failure — findPendingOutboxEvents throws
      const repo = (service as unknown as { vcsRepo: { findPendingOutboxEvents: Mock } }).vcsRepo;
      repo.findPendingOutboxEvents.mockRejectedValueOnce(new Error('DB connection timeout'));

      // SPEC: when DB dedup check fails, the handler must NOT fall through to enqueue.
      // If we cannot verify there is no duplicate, we must fail the request so the
      // provider retries later when the DB is available.
      let thrownError: unknown = null;
      try {
        await service.handleWebhook(connection, 'push', payload);
      } catch (e) {
        thrownError = e;
      }

      // The handler must NOT silently record when the dedup check failed.
      // Either throw an error (so provider retries) or return failure.
      expect(mockRecord).not.toHaveBeenCalled();
      if (!thrownError) {
        // If no error was thrown, we expect the result to indicate failure
        // (non-2xx response so provider retries)
        assert.fail('Expected HttpException or failure result when DB dedup check throws, but got neither');
      }
    });

    // Bug 1: recentCommitHashes is an unbounded in-memory Map that is never cleaned up.
    // Entries older than the 5-minute dedup window should be evicted so the Map
    // does not grow indefinitely on long-running server instances.
    it('should evict stale entries from the deduplication map after the 5-minute window expires', async () => {
      const connection = createMockConnection();

      const commit1 = { id: 'commit-1', message: 'm', timestamp: 't', author: { name: 'n', email: 'e' }, added: [], removed: [], modified: [] };
      const commit2 = { id: 'commit-2', message: 'm', timestamp: 't', author: { name: 'n', email: 'e' }, added: [], removed: [], modified: [] };
      const commit3 = { id: 'commit-3', message: 'm', timestamp: 't', author: { name: 'n', email: 'e' }, added: [], removed: [], modified: [] };

      let currentTime = 1700000000000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentTime);

      // Enqueue two different commits at T0
      await service.handleWebhook(connection, 'push', createPushPayload({ commits: [commit1] }));
      await service.handleWebhook(connection, 'push', createPushPayload({ commits: [commit2] }));

      // Both entries should be stored in the dedup map
      const mapAfterInsert: Map<string, number> = (service as unknown as { recentCommitHashes: Map<string, number> }).recentCommitHashes;
      expect(mapAfterInsert.size).toBe(2);

      // Advance time beyond the 5-minute dedup window (T0 + 6 minutes)
      currentTime = 1700000000000 + 6 * 60 * 1000;

      // Enqueue a third commit at T0+6min — eviction of stale entries should occur
      await service.handleWebhook(connection, 'push', createPushPayload({ commits: [commit3] }));

      // Spec: entries older than the 5-minute window (commit-1, commit-2) must be evicted.
      // Only commit-3 (enqueued at T0+6min) should remain in the map.
      const mapAfterEviction: Map<string, number> = (service as unknown as { recentCommitHashes: Map<string, number> }).recentCommitHashes;
      expect(mapAfterEviction.size).toBeLessThan(3);

      nowSpy.mockRestore();
    });
  });
});

describe('VcsWebhookService — cross-instance deduplication', () => {
  const connection = createMockConnection();
  const sharedCommit = { id: 'cross-instance-commit', message: 'm', timestamp: 't', author: { name: 'n', email: 'e' }, added: [], removed: [], modified: [] };

  // Bug 2: recentCommitHashes is an in-memory Map local to a single VcsWebhookService instance.
  // In a multi-instance deployment, each pod has its own Map — deduplication is per-instance only.
  // A commit pushed to two different instances within the 5-min window will be enqueued twice.
  // Spec: deduplication must work across instances (backed by shared state, not local memory).
  it('should prevent duplicate outbox events when the same commit is processed by two separate service instances within the deduplication window', async () => {
    // Shared state simulating the outboxEvent DB table
    const sharedEvents: SharedEnqueuedEvent[] = [];

    // Instance 1 — simulates pod A
    const record1 = vi.fn<(...args: [OutboxEventInput]) => Promise<OutboxEventDomain>>().mockImplementation((event: OutboxEventInput) => {
      const metadata = (event.metadata ?? {}) as { projectId: string; eventId: string };
      sharedEvents.push({
        type: event.type,
        eventId: metadata.eventId,
        projectId: metadata.projectId,
        status: 'pending',
        createdAt: Date.now(),
      });
      return Promise.resolve(resolveOutboxEvent());
    });
    const module1 = await buildTestingModule(record1, sharedEvents);
    const service1 = module1.get<VcsWebhookService>(VcsWebhookService);

    // Instance 2 — simulates pod B (fresh instance with its own in-memory Map)
    const record2 = vi.fn<(...args: [OutboxEventInput]) => Promise<OutboxEventDomain>>().mockResolvedValue(resolveOutboxEvent());
    const module2 = await buildTestingModule(record2, sharedEvents);
    const service2 = module2.get<VcsWebhookService>(VcsWebhookService);

    const payload = createPushPayload({ commits: [sharedCommit] });

    // Instance 1 (pod A) processes the push
    const result1 = await service1.handleWebhook(connection, 'push', payload);
    expect(result1.success).toBe(true);
    expect(record1).toHaveBeenCalledTimes(1);
    expect(record1).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'code_commit',
        metadata: { projectId: connection.projectId, eventId: sharedCommit.id },
      }),
    );

    // Instance 2 (pod B) processes the same push independently.
    // It has its own Map and no access to instance 1's in-memory dedup state.
    const result2 = await service2.handleWebhook(connection, 'push', payload);

    // SPEC: Instance 2 must NOT record because instance 1 already did within the same window.
    // The deduplication check relies on shared DB state (outboxEvent table), not local memory.
    expect(record2).not.toHaveBeenCalled();
    expect(result2.ignored).toBe(true);
  });

  it('should not silently skip re-enqueue when previous event was consumed and a new push arrives within the dedup window', async () => {
    // Shared DB state simulating the outboxEvent table
    const sharedEvents: SharedEnqueuedEvent[] = [];

    const recordWithTracking = vi.fn<(...args: [OutboxEventInput]) => Promise<OutboxEventDomain>>()
      .mockImplementation((event: OutboxEventInput) => {
        const metadata = (event.metadata ?? {}) as { projectId: string; eventId: string };
        sharedEvents.push({
          type: event.type,
          eventId: metadata.eventId,
          projectId: metadata.projectId,
          status: 'pending',
          createdAt: Date.now(),
        });
        return Promise.resolve(resolveOutboxEvent());
      });

    const module = await buildTestingModule(recordWithTracking, sharedEvents);
    const svc = module.get<VcsWebhookService>(VcsWebhookService);

    const connection = createMockConnection();
    const commitHash = 'commit-retry-after-consume';
    const payload = createPushPayload({
      commits: [
        { id: commitHash, message: 'm', timestamp: 't', author: { name: 'n', email: 'e' }, added: [], removed: [], modified: [] },
      ],
    });

    // First push — records successfully, in-memory map gets the entry
    const result1 = await svc.handleWebhook(connection, 'push', payload);
    expect(result1.success).toBe(true);
    expect(recordWithTracking).toHaveBeenCalledTimes(1);
    expect(recordWithTracking).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'code_commit', metadata: { projectId: connection.projectId, eventId: commitHash } }),
    );

    // Simulate: outbox processor consumes the event.
    // The DB row status changes to 'published' — no longer 'pending' or 'processing'.
    // Clear sharedEvents so the DB dedup mock returns empty (no pending events in DB).
    sharedEvents.length = 0;

    // Second push of the SAME commitHash within 5-minute dedup window.
    // SPEC: Since the previous event was consumed (no longer pending/processing),
    // this should create a NEW outbox event. The DB dedup check would return
    // empty, so record should proceed normally.
    const result2 = await svc.handleWebhook(connection, 'push', payload);

    expect(recordWithTracking).toHaveBeenCalledTimes(2);
    expect(result2.ignored).toBe(false);
  });

  it('should allow re-enqueue by a second instance after the first instance dedup window expires', async () => {
    // Verify the spec-correct flow: instance 1 records, time passes > 5 min,
    // instance 2 is allowed to record the same commitHash again.

    const record1 = vi.fn<(...args: [OutboxEventInput]) => Promise<OutboxEventDomain>>().mockResolvedValue(resolveOutboxEvent());
    const module1 = await buildTestingModule(record1);
    const service1 = module1.get<VcsWebhookService>(VcsWebhookService);

    const record2 = vi.fn<(...args: [OutboxEventInput]) => Promise<OutboxEventDomain>>().mockResolvedValue(resolveOutboxEvent());
    const module2 = await buildTestingModule(record2);
    const service2 = module2.get<VcsWebhookService>(VcsWebhookService);

    let currentTime = 1700000000000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentTime);

    const payload = createPushPayload({ commits: [sharedCommit] });

    // Instance 1 records at T0
    await service1.handleWebhook(connection, 'push', payload);
    expect(record1).toHaveBeenCalledTimes(1);

    // Advance time beyond 5-minute window
    currentTime = 1700000000000 + 6 * 60 * 1000;

    // Instance 2 should be allowed to record the same commit (not a duplicate — outside window)
    await service2.handleWebhook(connection, 'push', payload);
    expect(record2).toHaveBeenCalledTimes(1);

    nowSpy.mockRestore();
  });
});

/**
 * Permissions P2 US-005: the intake is a public request, so it enters as `SYSTEM/anonymous` (US-002). The
 * intake is the system's own write, so `handleWebhook` overrides that with `SYSTEM/vcs`.
 */
describe('VcsWebhookService — the intake runs as SYSTEM/vcs (P2 US-005)', () => {
  const anonymousIntake = <T>(fn: () => T): T =>
    runWithActionContext({ actor: { type: 'SYSTEM', id: 'anonymous' }, origin: 'rest' }, fn);

  function openedPayload(): GitHubWebhookPayload {
    return {
      action: 'opened',
      pull_request: {
        number: 7,
        title: 'feat: a change',
        body: null,
        user: { login: 'dev' },
        html_url: 'https://github.com/owner/repo/pull/7',
        state: 'open',
        draft: false,
        merged: false,
        merged_at: null,
        merged_by: null,
        base: { ref: 'main', repo: { full_name: 'owner/repo' } },
        head: { ref: 'feat/a-change', repo: { full_name: 'owner/repo' } },
      },
    };
  }

  it('an issue and a push of another repository are ignored too', async () => {
    const record = vi.fn<(...args: [OutboxEventInput]) => Promise<OutboxEventDomain>>().mockResolvedValue(resolveOutboxEvent());
    const module = await buildTestingModule(record);
    const sync = module.get(VcsSyncService);
    const service = module.get(VcsWebhookService);
    const repository = (full_name: string) => ({ id: 1, full_name, name: full_name.split('/')[1] ?? '', owner: { login: 'owner', id: 1 } });
    const issue = { number: 1, title: 'i', body: null, user: { login: 'dev' }, html_url: 'u', labels: [], created_at: '2027-01-01T00:00:00Z' };
    const commits = [{ id: 'c1', message: 'm', timestamp: 't', author: { name: 'n', email: 'e' }, added: [], removed: [], modified: [] }];
    try {
      for (const [event, payload] of [
        ['issues.opened', { action: 'opened', issue, repository: repository('owner/other') }],
        ['push', { action: '', ref: 'refs/heads/main', commits, sender: { id: 1, login: 'dev', type: 'User' }, repository: repository('owner/other') }],
      ] as const) {
        const result = await anonymousIntake(() => service.handleWebhook(createMockConnection(), event, { ...payload, ...('commits' in payload ? { commits: [...payload.commits] } : {}) } as unknown as GitHubWebhookPayload));
        expect(result).toMatchObject({ ignored: true, reason: 'Delivery is for another repository' });
      }
      expect(sync.filterByAllowedAuthors).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    } finally {
      await module.close();
    }
  });

  it.each(['opened', 'closed', 'reopened', 'synchronize'])('a PR that was %s in another repository changes no link of the same number', async (action) => {
    const repo = createMockVcsRepository();
    const record = vi.fn<(...args: [OutboxEventInput]) => Promise<OutboxEventDomain>>().mockResolvedValue(resolveOutboxEvent());
    const module = await buildTestingModule(record, undefined, repo);
    const payload = openedPayload();
    const pr = payload.pull_request as NonNullable<GitHubWebhookPayload['pull_request']>;
    const foreign = { ...payload, action, pull_request: { ...pr, merged: action === 'closed', base: { ref: 'main', repo: { full_name: 'owner/other' } } } };
    try {
      const result = await anonymousIntake(() => module.get(VcsWebhookService).handleWebhook(createMockConnection(), 'pull_request', foreign));
      expect(result).toMatchObject({ success: true, ignored: true, reason: 'Delivery is for another repository' });
      expect(repo.findTicketLinksForConnectionPr).not.toHaveBeenCalled();
      const same = { ...payload, pull_request: { ...pr, base: { ref: 'main', repo: { full_name: 'Owner/Repo' } } } };
      repo.findTicketLinksForConnectionPr.mockResolvedValue([]);
      await anonymousIntake(() => module.get(VcsWebhookService).handleWebhook(createMockConnection(), 'pull_request', same));
      expect(repo.findTicketLinksForConnectionPr).toHaveBeenCalledTimes(1);
    } finally {
      await module.close();
    }
  });

  it('AC-4: a pull_request opened that matches a link writes the PR state as SYSTEM/vcs', async () => {
    const repo = createMockVcsRepository();
    repo.findTicketLinksForConnectionPr.mockResolvedValue([{
      id: 'link-1',
      ticketId: 't-1',
      prNumber: 7,
      prState: 'open',
      url: 'https://github.com/owner/repo/pull/7',
      externalRef: null,
    }]);
    const seen: Array<ActionContext | undefined> = [];
    repo.updateTicketLinkWithPrState.mockImplementation(async () => {
      seen.push(currentContext());
      return { result: 'updated', previousState: null };
    });
    const record = vi.fn<(...args: [OutboxEventInput]) => Promise<OutboxEventDomain>>().mockResolvedValue(resolveOutboxEvent());
    const module = await buildTestingModule(record, undefined, repo);
    const service = module.get<VcsWebhookService>(VcsWebhookService);

    try {
      await anonymousIntake(() => service.handleWebhook(createMockConnection(), 'pull_request', openedPayload()));
    } finally {
      await module.close();
    }

    expect(seen).toHaveLength(1);
    expect(seen[0]?.actor).toEqual({ type: 'SYSTEM', id: 'vcs' });
  });
});

/**
 * Review B1: the intake's audit decision reads the state the write replaced under its row lock, never
 * the snapshot each handler looks up before the transaction. A state another writer already stored adds
 * no entry; a change interleaved since the lookup is recorded once, with the state it replaced.
 */
describe('VcsWebhookService — prState change detection (review B1)', () => {
  const snapshot = (prState: string | null) => ({
    id: 'link-1',
    ticketId: 't-1',
    prNumber: 7,
    prState,
    url: 'https://github.com/owner/repo/pull/7',
    externalRef: null,
    ticket: { id: 't-1', status: 'CREATED', projectId: 'project-1', number: 42, externalVcsId: null },
  });

  const pullRequest = (action: string): GitHubWebhookPayload => ({
    action,
    pull_request: {
      number: 7,
      title: 'feat: a change',
      body: null,
      user: { login: 'dev' },
      html_url: 'https://github.com/owner/repo/pull/7',
      state: 'open',
      draft: false,
      merged: false,
      merged_at: null,
      merged_by: null,
      base: { ref: 'main', repo: { full_name: 'owner/repo' } },
      head: { ref: 'feat/a-change', repo: { full_name: 'owner/repo' } },
    },
  });

  /** The handler's snapshot says `open`; the write reports whatever the test tells it it replaced. */
  async function handle(write: PrStateWriteOutcome) {
    const repo = createMockVcsRepository();
    repo.findTicketLinksForConnectionPr.mockResolvedValue([snapshot('open')] as never);
    repo.updateTicketLinkWithPrState.mockResolvedValue(write);
    const record = vi.fn().mockResolvedValue(undefined);
    const module = await Test.createTestingModule({
      providers: [
        VcsWebhookService,
        { provide: VCS_REPOSITORY, useValue: repo },
        { provide: VcsSyncService, useValue: createMockSyncService() },
        { provide: VcsPrSyncService, useValue: createMockPrSyncService() },
        { provide: NathappOutboxService, useValue: createMockOutboxService(vi.fn()) },
        { provide: VCS_CFG, useValue: { encryptionKey: 'test-key', defaultPollingIntervalMs: 600000, githubApiUrl: 'https://api.github.com' } },
        {
          provide: AuditRecorder,
          useValue: {
            audited: async (fn: () => Promise<unknown>, entriesOf: (result: unknown) => unknown) => {
              const result = await fn();
              const entries = entriesOf(result);
              for (const entry of Array.isArray(entries) ? entries : entries ? [entries] : []) await record(entry);
              return result;
            },
            record,
          },
        },
        { provide: VcsLinkExtractorService, useValue: { extractLinksFromPr: vi.fn() } },
      ],
    }).compile();
    return { service: module.get(VcsWebhookService), record, module };
  }

  it('records the state the write replaced, not the snapshot the handler looked up', async () => {
    const { service, record, module } = await handle({ result: 'updated', previousState: 'draft' });

    try {
      await service.handleWebhook(createMockConnection(), 'pull_request', pullRequest('reopened'));
    } finally {
      await module.close();
    }

    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'system.vcs.webhook-intake',
      resourceId: 'link-1',
      summary: 'pr draft -> open',
    }));
  });

  it('acknowledges a shared state-changed outcome without an audit entry', async () => {
    const { service, record, module } = await handle({ result: 'state-changed', previousState: 'closed' });
    try {
      expect(await service.handleWebhook(createMockConnection(), 'pull_request', pullRequest('reopened')))
        .toEqual({ success: true, ignored: true, reason: 'PR state changed concurrently' });
      expect(record).not.toHaveBeenCalled();
    } finally {
      await module.close();
    }
  });

  it('records nothing when the write replaced the state it targeted', async () => {
    const { service, record, module } = await handle({ result: 'updated', previousState: 'closed' });

    try {
      await service.handleWebhook(createMockConnection(), 'pull_request', pullRequest('closed'));
    } finally {
      await module.close();
    }

    expect(record).not.toHaveBeenCalled();
  });
});

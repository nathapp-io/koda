import type { MockScope } from './mock-scope';
import type { TargetWorktree } from './mock-targets';

/**
 * The `Mock` / `MockVersion` repository contract. A mock is one HTML document of a thread; each stored
 * version names its bytes in the artifact store by `storageKey`.
 *
 * `MOCK_REPOSITORY` is provided by `MocksModule` only and never exported: other modules go through
 * `MocksService`.
 */
export const MOCK_REPOSITORY = Symbol('MOCK_REPOSITORY');

export interface MockRecord {
  id: string;
  projectId: string;
  threadId: string;
  ticketId: string | null;
  title: string;
  slug: string;
  createdByType: string;
  createdById: string;
  /** ACTIVE | ARCHIVED */
  status: string;
  /** 0 only inside the transaction that creates the mock. */
  latestVersion: number;
  updatedAt: Date;
  /** The approved version and who approved it; all four are null until approval. */
  approvedVersion: number | null;
  approvedAt: Date | null;
  approvedByType: string | null;
  approvedById: string | null;
  /** The repositories the mock is aimed at; empty means the default (`mocksForWorktree`). */
  targetRepoIds: string[];
}

export interface MockVersionRecord {
  id: string;
  mockId: string;
  version: number;
  storageKey: string;
  bytes: number;
  sha256: string;
  note: string;
  jobId: string | null;
  toolCallId: string | null;
  createdByType: string;
  createdById: string;
  createdAt: Date;
  /** Set once retention has deleted the bytes. */
  expiredAt: Date | null;
}

export type NewMock = Pick<
  MockRecord,
  'projectId' | 'threadId' | 'ticketId' | 'title' | 'slug' | 'createdByType' | 'createdById'
>;

export type NewMockVersion = Omit<MockVersionRecord, 'id' | 'createdAt' | 'expiredAt'>;

/** A mock with its versions, newest first. */
export type MockWithVersions = MockRecord & { versions: readonly MockVersionRecord[] };

export interface MockApproval {
  version: number;
  /** USER | AGENT */
  byType: string;
  byId: string;
  at: Date;
}

/** Which of a project's mocks to list. An omitted field, or `openComments: false`, narrows nothing. */
export interface MockListFilter {
  status: 'ACTIVE' | 'ARCHIVED' | 'ALL';
  approved?: boolean;
  openComments?: boolean;
  ticketId?: string;
  threadId?: string;
}

export type MockListRow = MockRecord & {
  threadTitle: string;
  /** `KEY-N`; null for no ticket or a soft-deleted one. */
  ticketRef: string | null;
};

/** The version an earlier tool call stored. */
export interface StoredMockCall {
  mockId: string;
  slug: string;
  version: number;
  bytes: number;
}

/** One approved mock version, as a publish of the thread writes it. */
export interface ApprovedMock {
  id: string;
  slug: string;
  version: number;
  sha256: string;
  bytes: number;
  targetRepoIds: string[];
}

/** A worktree of a thread, live or removed, as the target rule reads it. */
export type ThreadTargetWorktree = TargetWorktree;

export interface MockRepository {
  /** The thread a new mock would belong to; null when the project has no such thread. */
  findThread(projectId: string, threadId: string): Promise<{ ticketId: string | null } | null>;
  /** What decides through which door the mocks of a thread are reached; null when there is no such thread. */
  findThreadDoor(threadId: string): Promise<{ kind: string; createdById: string } | null>;
  countActive(threadId: string): Promise<number>;
  /** The slugs of the thread's mocks that start with `prefix`. */
  findSlugs(threadId: string, prefix: string): Promise<string[]>;
  create(row: NewMock): Promise<MockRecord>;
  findById(mockId: string): Promise<MockRecord | null>;
  /** Reads the mock under `SELECT ... FOR UPDATE`; call inside a transaction. */
  lockById(mockId: string): Promise<MockRecord | null>;
  addVersion(row: NewMockVersion): Promise<void>;
  setLatestVersion(mockId: string, version: number): Promise<void>;
  findReplay(jobId: string, toolCallId: string): Promise<StoredMockCall | null>;
  findVersion(mockId: string, version: number): Promise<MockVersionRecord | null>;
  findWithVersions(mockId: string): Promise<MockWithVersions | null>;
  /** The thread's mocks, most recently updated first; none when the scope's door does not reach the thread. */
  listByThread(scope: MockScope, threadId: string): Promise<MockWithVersions[]>;
  /** The thread's ACTIVE mocks with an approved version whose bytes are still stored. */
  listApproved(threadId: string): Promise<ApprovedMock[]>;
  /** Every worktree of the thread, removed ones included: the target rule needs what a removed one declared. */
  listWorktrees(threadId: string): Promise<ThreadTargetWorktree[]>;
  /** The versions whose bytes are still stored, newest first. */
  findUnexpired(mockId: string): Promise<MockVersionRecord[]>;
  markExpired(versionId: string, at: Date): Promise<void>;
  /** Null clears the approval. */
  setApproval(mockId: string, approval: MockApproval | null): Promise<void>;
  setTitle(mockId: string, title: string): Promise<void>;
  setTargets(mockId: string, targetRepoIds: string[]): Promise<void>;
  setStatus(mockId: string, status: 'ACTIVE' | 'ARCHIVED'): Promise<void>;
  /** The storage keys of the versions whose bytes are still stored. */
  findStorageKeys(mockId: string): Promise<string[]>;
  /** Removes the mock; its versions and comments go by cascade. */
  delete(mockId: string): Promise<void>;
  /**
   * A page of the project's mocks, most recently updated first, and how many match in all. A workspace thread's mocks
   * are not the project's, though they carry its id.
   */
  listByProject(projectId: string, filter: MockListFilter, skip: number, take: number): Promise<{ rows: MockListRow[]; total: number }>;
}

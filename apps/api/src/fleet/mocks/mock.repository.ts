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

/** The version an earlier tool call stored. */
export interface StoredMockCall {
  mockId: string;
  slug: string;
  version: number;
  bytes: number;
}

export interface MockRepository {
  /** The thread a new mock would belong to; null when the project has no such thread. */
  findThread(projectId: string, threadId: string): Promise<{ ticketId: string | null } | null>;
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
  /** The thread's mocks, most recently updated first. */
  listByThread(projectId: string, threadId: string): Promise<MockWithVersions[]>;
  /** Unexpired versions older than the newest `keep` unexpired ones. */
  findPrunable(mockId: string, keep: number): Promise<MockVersionRecord[]>;
  markExpired(versionId: string, at: Date): Promise<void>;
}

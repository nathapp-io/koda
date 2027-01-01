import type { PrismaClient } from '../../generated/prisma/client';

/**
 * Transaction-scoped Postgres advisory locks (two-int form).
 *
 * Call only inside txManager.run: pg_advisory_xact_lock is released at
 * COMMIT/ROLLBACK, so outside a transaction it would release immediately.
 * The lock serializes a check-then-write (e.g. "is this the last admin?")
 * that a unique index cannot express.
 */
export const KODA_LOCK_CLASS = { GLOBAL: 72400, PROJECT_MEMBERS: 72401, PROJECT_AGENTS: 72402, THREAD_MOCKS: 72403 } as const;

export const GlobalLock = {
  USER_BOOTSTRAP: 1,
  USER_ADMINISTRATION: 2,
  /** The `HEARTBEATS_MAX` quota: a create counts the rows and inserts under this lock. */
  HEARTBEAT_QUOTA: 3,
  /** The `FLEET_ENVIRONMENTS_MAX` quota: a create counts the rows and inserts under this lock. */
  ENVIRONMENT_QUOTA: 4,
} as const;
export type GlobalLockKey = (typeof GlobalLock)[keyof typeof GlobalLock];

type RawQueryClient = Pick<PrismaClient, '$queryRaw'>;

// The lock function returns `void`, which Prisma cannot deserialize, so it
// runs in a subquery and the statement returns a constant instead.
export async function lockGlobal(db: RawQueryClient, key: GlobalLockKey): Promise<void> {
  await db.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(${KODA_LOCK_CLASS.GLOBAL}::int4, ${key}::int4)) AS l`;
}

export async function lockProjectMembers(db: RawQueryClient, projectId: string): Promise<void> {
  await db.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(${KODA_LOCK_CLASS.PROJECT_MEMBERS}::int4, hashtext(${projectId}))) AS l`;
}

/**
 * Serializes a project's agent roster against ticket assignment in that project
 * (S4c US-003/US-004): a removal counts the agent's open tickets, and an assign
 * checks the roster, so both take this lock before reading. A different class
 * from PROJECT_MEMBERS so roster writes never block membership writes.
 */
export async function lockProjectAgents(db: RawQueryClient, projectId: string): Promise<void> {
  await db.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(${KODA_LOCK_CLASS.PROJECT_AGENTS}::int4, hashtext(${projectId}))) AS l`;
}

/** Serializes the active mocks limit of one thread: a new mock and a restore both count before they add one. */
export async function lockThreadMocks(db: RawQueryClient, threadId: string): Promise<void> {
  await db.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(${KODA_LOCK_CLASS.THREAD_MOCKS}::int4, hashtext(${threadId}))) AS l`;
}

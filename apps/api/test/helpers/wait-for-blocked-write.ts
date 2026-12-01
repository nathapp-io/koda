/**
 * The lock-interleaving probe the concurrency cases of a DB-backed spec use instead of a sleep.
 *
 * A fixed sleep cannot answer "has the other transaction reached the statement this one blocks?":
 * a slow request may still be before its write when the holding transaction commits, and it then reads
 * the committed row and takes a path the case is not about — so the case either proves nothing or fails
 * intermittently. Polling `pg_blocking_pids` for a waiter blocked by the holding backend is the state
 * itself, and asserting the pending call has not answered keeps a case from passing by racing itself.
 */
import type { PrismaClient } from '../../src/generated/prisma/client';

/** Waits `ms`. Only the poll below uses it. */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How long a backend may take to reach the lock before the case gives up. */
const DEFAULT_TIMEOUT_MS = 10_000;

/** Read inside the holding transaction, never from an arbitrary pooled connection. */
export async function backendPid(db: Pick<PrismaClient, '$queryRaw'>): Promise<number> {
  const [backend] = await db.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  return backend.pid;
}

/**
 * Resolves once a backend is blocked by `holdingPid`, asserting all the while that `pending` — the request
 * or service call the case is about — has not answered.
 *
 * `description` names `pending` in the failure, so a case that never blocked says what did not; it is
 * phrased to follow "never blocked on a lock", e.g. `'the setup request'`.
 *
 * `pending` must already be running: a supertest `Test` fires only when it is awaited or has a handler
 * attached, so pass an awaited IIFE (`(async () => await request(server)...)()`) or attach the caller's
 * handler first.
 */
export async function waitForBlockedWrite(
  db: Pick<PrismaClient, '$queryRaw'>,
  holdingPid: number,
  pending: Promise<unknown>,
  description: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<void> {
  let answered = false;
  const settled = () => { answered = true; };
  pending.then(settled, settled);

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [waiting] = await db.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database()
        AND ${holdingPid}::int = ANY(pg_blocking_pids(pid))`;
    if (waiting.waiting > 0) {
      expect(answered).toBe(false);
      return;
    }
    if (Date.now() > deadline) throw new Error(`${description} never blocked on a lock`);
    await sleep(10);
  }
}

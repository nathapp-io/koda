import { Prisma } from '../../generated/prisma/client';
import type { PrismaClient } from '../../generated/prisma/client';
import { FleetJobKind, FleetJobState } from '../../common/enums';
import { ACTIVE_STATES, TERMINAL_STATES } from './job-state';

/** attention-resolved-failures US-001: which jobs the unresolved-failure rule is asked about. */
export interface AttentionFailureScope {
  /** Absent means every project. An empty list answers no ids. */
  projectIds?: readonly string[];
  /** Keeps jobs that ended at or after this time, and jobs whose finishedAt is null. */
  finishedSince?: Date;
}

/** The states a job that needs a person ended in (the rule's condition 1). */
const FAILURE_STATES: readonly FleetJobState[] = [FleetJobState.FAILED, FleetJobState.ESCALATED, FleetJobState.CRASHED];

/** A pull request in one of these states resolves the failure (condition 3); any other value, or none, does not. */
const RESOLVED_PR_STATES: readonly string[] = ['merged', 'closed'];

/**
 * The terminal states that can be newer than a failure: every terminal state but CANCELLED, which is never newer.
 * A job of one of these states supersedes a failure only when it ended later.
 */
const SUPERSEDING_TERMINAL_STATES: readonly FleetJobState[] =
  TERMINAL_STATES.filter((state) => state !== FleetJobState.CANCELLED);

/**
 * attention-resolved-failures US-001: the ids of the unresolved failures in scope, in no particular order.
 *
 * The rule is one SQL statement — Prisma cannot express "no newer job of the same attempt key" — and every condition
 * is an independent filter joined by AND:
 *
 * 1. the job ended FAILED, ESCALATED or CRASHED;
 * 2. nobody dismissed it (`attentionDismissedAt` is null);
 * 3. its pull request is neither merged nor closed (an unknown state keeps it);
 * 4. no other job of the same attempt key is newer.
 *
 * The attempt key is `(repoId, command, feature)`, plus the agent step for the AGENT command alone — `flowStep` when
 * it is set, else the `name` in `agentInput`. Every other command ignores `flowStep`, so a RUN started by hand
 * supersedes a failed RUN of a flow, while a review step and a ruling step of one flow never hide each other.
 *
 * Job `n` is newer than failed job `j` when it shares the attempt key, `n.id` differs from `j.id`, and either `n` is
 * active (QUEUED, ASSIGNED, RUNNING, UPLOADING) or `n` ended later — the end being `finishedAt`, or `queuedAt` when
 * `finishedAt` is null, with the greater `id` newer on a tie. The comparison uses the end time because a requeue
 * keeps the job's original `queuedAt`.
 *
 * Conditions 2 and 3 apply to the job itself and never to the comparison, so dismissing the newest failure never
 * brings an older one back. The caller's time window is one more filter on the job itself; it never limits which
 * jobs count as newer.
 */
export async function findAttentionFailureIds(
  db: Pick<PrismaClient, '$queryRaw'>,
  scope: AttentionFailureScope,
): Promise<string[]> {
  // An empty scope selects nothing; `IN ()` is not valid SQL.
  if (scope.projectIds && scope.projectIds.length === 0) return [];

  const projectFilter = scope.projectIds
    ? Prisma.sql`AND j."projectId" IN (${Prisma.join([...scope.projectIds])})`
    : Prisma.empty;
  // Prisma stores DateTime as UTC in `timestamp(3)`; bind the ISO string and cast, so the session time zone
  // can never shift it — the same binding `casAssign` uses.
  const finishedFilter = scope.finishedSince
    ? Prisma.sql`AND (j."finishedAt" IS NULL OR j."finishedAt" >= CAST(${scope.finishedSince.toISOString()} AS timestamp(3)))`
    : Prisma.empty;

  const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT j."id"
      FROM "FleetJob" j
     WHERE j."state" IN (${Prisma.join([...FAILURE_STATES])})
       AND j."attentionDismissedAt" IS NULL
       AND (j."prState" IS NULL OR j."prState" NOT IN (${Prisma.join([...RESOLVED_PR_STATES])}))
       ${projectFilter}
       ${finishedFilter}
       AND NOT EXISTS (
         SELECT 1
           FROM "FleetJob" n
          WHERE n."id" <> j."id"
            AND n."repoId" = j."repoId"
            AND n."command" = j."command"
            AND n."feature" = j."feature"
            AND (
              j."command" <> ${FleetJobKind.AGENT}
              OR COALESCE(j."flowStep", j."agentInput" ->> 'name')
                 IS NOT DISTINCT FROM COALESCE(n."flowStep", n."agentInput" ->> 'name')
            )
            AND (
              n."state" IN (${Prisma.join([...ACTIVE_STATES])})
              OR (
                n."state" IN (${Prisma.join([...SUPERSEDING_TERMINAL_STATES])})
                AND (
                  COALESCE(n."finishedAt", n."queuedAt") > COALESCE(j."finishedAt", j."queuedAt")
                  OR (
                    COALESCE(n."finishedAt", n."queuedAt") = COALESCE(j."finishedAt", j."queuedAt")
                    AND n."id" > j."id"
                  )
                )
              )
            )
       )
  `);
  return rows.map((row) => row.id);
}

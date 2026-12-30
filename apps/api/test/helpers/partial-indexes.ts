/**
 * Partial unique indexes that `prisma db push` cannot create. Each statement is shipped
 * verbatim by a migration (pinned by test/unit/fleet/partial-indexes.spec.ts) and replayed
 * by test/global-setup.ts after the push.
 */
export const PARTIAL_UNIQUE_INDEXES: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS "ChatMessage_waiting_createdAt_idx" ON "ChatMessage" ("createdAt") WHERE "status" = 'waiting'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "FleetJob_active_repo_feature_key" ON "FleetJob" ("repoId", "feature") WHERE "state" IN ('QUEUED', 'ASSIGNED', 'RUNNING', 'UPLOADING')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "BudgetIncident_threshold_key" ON "BudgetIncident" ("policyId", "kind", "windowStart", "amountUsd") WHERE "kind" IN ('warn', 'hard_stop')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "FleetJob_schedule_queued_key" ON "FleetJob" ("scheduleId") WHERE "state" = 'QUEUED'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "FleetHealthAlert_open_subject_key" ON "FleetHealthAlert" ("kind", "subjectKey") WHERE "closedAt" IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "ChatThread_active_repo_feature_key" ON "ChatThread" ("repoId", "feature") WHERE "status" = 'ACTIVE'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "RoleBinding_principalId_roleId_projectId_key" ON "RoleBinding" ("principalType", "principalId", "roleId", "projectId") WHERE "projectId" IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "RoleBinding_principalId_roleId_global_key" ON "RoleBinding" ("principalType", "principalId", "roleId") WHERE "projectId" IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "VcsConnection_legacy_project_key" ON "VcsConnection" ("projectId") WHERE "fleetRepoId" IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "Ticket_projectId_externalVcsId_legacy_key" ON "Ticket" ("projectId", "externalVcsId") WHERE "externalVcsRepo" IS NULL`,
  `CREATE INDEX IF NOT EXISTS "ThreadWorktree_live_prState_idx" ON "ThreadWorktree" ("prState") WHERE "removedAt" IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "FleetMission_live_repo_key" ON "FleetMission" ("repoId") WHERE "state" IN ('PENDING', 'RUNNING', 'PAUSED')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "OperatorFinding_open_key" ON "OperatorFinding" ("key") WHERE "closedAt" IS NULL`,
];

-- #702 A-L5: every sync of a runner with `worktreeCleanup` lists its done worktrees (`doneWorktreesFor`): live rows
-- (`removedAt` IS NULL) whose PR is merged or closed. Removed rows are kept for the life of the thread, so the
-- partial index covers only the live ones the query reads. `prisma db push` cannot express a partial index; the
-- test setup replays this statement from `test/helpers/partial-indexes.ts`.

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ThreadWorktree_live_prState_idx" ON "ThreadWorktree" ("prState") WHERE "removedAt" IS NULL;

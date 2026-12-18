-- thread-spec-panel-flow US-002: the numbered spec drafts a runner uploads for a thread's worktrees.
--
-- A PROJECT thread drafts a spec in each checkout its agent opens, but the owner cannot read the draft until it is
-- published (a `write_doc` line carries only a path and a byte count). `ThreadSpecVersion` stores each uploaded draft
-- of a worktree's spec: the content, its UTF-8 length, its lowercase hex SHA-256 and the turn (`jobId`, no foreign
-- key) that uploaded it. Versions are numbered per worktree from 1 and never reused — the (worktreeId, version) unique
-- index holds that — and a worktree's row answers the newest one through `latestSpecVersion`/`latestSpecSha256`.
--
-- `publishedSpecSha256` is the hash of the spec the last publish committed, as the runner reports it on its
-- `published` line (US-003/US-004 write it); the panel reads the published version as the stored version whose
-- `sha256` equals it. All three columns are null on every existing row: no draft was stored before this migration.
--
-- Deleting a worktree row (with its thread) deletes the drafts it holds.

-- AlterTable
ALTER TABLE "ThreadWorktree"
  ADD COLUMN "latestSpecVersion" INTEGER,
  ADD COLUMN "latestSpecSha256" TEXT,
  ADD COLUMN "publishedSpecSha256" TEXT;

-- CreateTable
CREATE TABLE "ThreadSpecVersion" (
    "id" TEXT NOT NULL,
    "worktreeId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "jobId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ThreadSpecVersion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ThreadSpecVersion_worktreeId_version_key" ON "ThreadSpecVersion"("worktreeId", "version");

-- AddForeignKey
ALTER TABLE "ThreadSpecVersion" ADD CONSTRAINT "ThreadSpecVersion_worktreeId_fkey" FOREIGN KEY ("worktreeId") REFERENCES "ThreadWorktree"("id") ON DELETE CASCADE ON UPDATE CASCADE;

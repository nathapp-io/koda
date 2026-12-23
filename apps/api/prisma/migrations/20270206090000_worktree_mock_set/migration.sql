-- mock-publish: what each worktree last published of its thread's mocks, and what a publish left out. Additive only.
-- AlterTable
ALTER TABLE "ThreadWorktree" ADD COLUMN     "mockSkipReason" TEXT,
ADD COLUMN     "mockSkipSetSha256" TEXT,
ADD COLUMN     "publishedMockSetSha256" TEXT;


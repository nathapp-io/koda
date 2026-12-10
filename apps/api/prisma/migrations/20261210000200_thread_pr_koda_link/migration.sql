-- pr-commands US-011 (PUBLISH-ENH-1): the project's switch for the koda link in a thread-published PR body.
--
-- koda stores no repository visibility, so it cannot guess whether a back-link to the thread is safe to
-- show on a repository the world can read. The project decides instead, and `true` is what every body
-- read before this column existed.
--
-- Additive: one boolean with a default, so no row is rewritten.

-- AlterTable
ALTER TABLE "Project" ADD COLUMN "threadPrKodaLink" BOOLEAN NOT NULL DEFAULT true;

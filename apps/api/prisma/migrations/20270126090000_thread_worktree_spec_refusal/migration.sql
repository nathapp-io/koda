-- spec-upload-refusal US-002: the last spec upload refused for a thread worktree.
--
-- `specRefusalReason` is why (`too_large` | `not_text` | `unreadable` | `hash_mismatch`), `specRefusalBytes` how many
-- bytes the refusal measured (null when the runner could not measure the file, as for `unreadable`) and
-- `specRefusedAt` when the refusal was recorded. All three are nullable with no default: every row written before
-- this migration holds a checkout whose spec panel is current, and the next accepted upload clears all three.

-- AlterTable
ALTER TABLE "ThreadWorktree"
  ADD COLUMN "specRefusalReason" TEXT,
  ADD COLUMN "specRefusalBytes" INTEGER,
  ADD COLUMN "specRefusedAt" TIMESTAMP(3);

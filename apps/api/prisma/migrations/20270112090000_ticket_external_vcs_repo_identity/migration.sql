-- B3 (repo issue import): a ticket imported from an issue records the repository it came from, so two
-- repositories can import issues without shadowing each other.
--
-- `externalVcsId` is `<owner>/<name>#<n>`, which is not an identity: the same owner and name can exist on
-- GitHub and GitLab, and on two GitLab hosts. Importing `acme/app#5` from one repository made the same
-- issue of the other one silently skip (`@@unique([projectId, externalVcsId])`), and the classic auto-PR
-- could not tell the two repositories apart either.
--
-- `externalVcsRepo` carries the unambiguous identity (`provider:host/owner/name`, e.g.
-- `github:github.com/acme/app`), written by every import a repo-bound record runs. It stays NULL for
-- tickets no repository imported and for rows imported before the identity existed; the import code
-- adopts those unqualified rows for the same repository, so nothing is imported twice.

ALTER TABLE "Ticket" ADD COLUMN "externalVcsRepo" TEXT;

DROP INDEX "Ticket_projectId_externalVcsId_key";

CREATE UNIQUE INDEX "Ticket_projectId_externalVcsRepo_externalVcsId_key" ON "Ticket"("projectId", "externalVcsRepo", "externalVcsId");

-- Postgres treats NULLs in a unique index as distinct, so the index above decides nothing for a ticket
-- imported under no identity (a legacy record keeps importing `owner/repo#N`). The partial index keeps the
-- original guarantee for exactly those rows: one ticket per issue per project, however the import races.
CREATE UNIQUE INDEX IF NOT EXISTS "Ticket_projectId_externalVcsId_legacy_key" ON "Ticket" ("projectId", "externalVcsId") WHERE "externalVcsRepo" IS NULL

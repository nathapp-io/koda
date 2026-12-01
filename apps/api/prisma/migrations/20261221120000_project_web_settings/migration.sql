-- thread-web-tools US-002: the project's web tools settings.
--
-- `webEnabled` turns web tools on for the project's native threads (default off, so every existing
-- project keeps no web); `webSearchBackend` names the search provider (tavily, brave, exa or searxng —
-- a plain string column, koda keeps no Prisma enums) and `webSearchBaseUrl` is the searxng instance
-- the project admin chose, null for every other backend.
--
-- Additive: one boolean with a default and two nullable columns, so no row is rewritten.

-- AlterTable
ALTER TABLE "Project" ADD COLUMN "webEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "webSearchBackend" TEXT,
ADD COLUMN "webSearchBaseUrl" TEXT;

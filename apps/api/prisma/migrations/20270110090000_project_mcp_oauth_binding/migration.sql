-- Branch review B1 and B4: bind a begun MCP OAuth sign-in to the configuration it was begun under.
--
-- A Connect reads its server, runs OAuth discovery (which can take seconds) and only then stores the pending
-- row. A settings PATCH landing in that window used to be invisible: the pending row's `createdAt` was newer
-- than the PATCH's `endpointChangedAt`, so the callback's fence passed and the old endpoint's token was stored
-- for the new endpoint. A Disconnect had the mirror problem: a callback that had already redeemed its pending
-- row kept exchanging the code, and its upsert reconnected the server after the Disconnect answered 204.
--
-- Two recorded versions close both. `ProjectMcpOAuthPending."endpointChangedAt"` keeps the server's endpoint
-- marker as it was when the begin started (null when the endpoint had never changed), and the callback refuses
-- a server whose marker differs — an exact comparison, so the ordering of two timestamps no longer matters.
-- `ProjectMcpServer."oauthGeneration"` is a counter a Disconnect advances by one; the pending row records the
-- generation it was begun under and the callback refuses any other, so a Disconnect commits before the session
-- upsert or the upsert refuses.
--
-- Additive: one integer column with a default on the server (no row rewritten) and two columns on the pending
-- table. `endpointChangedAt` and `oauthGeneration` are null/zero on rows written before this migration, which
-- is exactly the version such a row was begun under.

-- AlterTable
ALTER TABLE "ProjectMcpServer" ADD COLUMN "oauthGeneration" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "ProjectMcpOAuthPending" ADD COLUMN "endpointChangedAt" TIMESTAMP(3),
ADD COLUMN "oauthGeneration" INTEGER NOT NULL DEFAULT 0;

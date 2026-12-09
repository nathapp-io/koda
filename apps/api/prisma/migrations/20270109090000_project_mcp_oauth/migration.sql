-- thread-mcp US-002: OAuth for a project MCP server.
--
-- The five settings columns are flat, so the create and the PATCH keep their per-field semantics: `authKind`
-- (`static` | `oauth`) says how the endpoint proves who koda is, and the four `oauth*` columns carry the
-- grant, the client, the scope and the issuer. They are String columns, not Prisma enums, like
-- `tokenScheme` and `transport` beside them. `authKind` is not null with a `static` default, so every
-- existing server keeps the vault token it already sends and no row needs rewriting; the `oauth*` columns
-- are nullable and stay null for a static server.
--
-- `ProjectMcpOAuthSession` is the one sign-in per server (`serverRowId` is unique, so the unique index is
-- also the look-up). `encryptedAccessToken` is the authoritative token for both grants — the callback, a
-- refresh and a mint write it together with `accessTokenFingerprint` and `accessTokenExpiresAt` — and
-- `encryptedEntry` is the whole nax-agent entry (`authorization_code` only) that the next refresh needs.
-- Both secrets are sealed with the vault's key, so the columns hold ciphertext only. `connectedById` and
-- `startedById` are plain columns with no foreign key: a deleted user leaves the attribution behind,
-- exactly as the other creator columns do.
--
-- `ProjectMcpOAuthPending` holds a begun sign-in until its callback. `state` is unique, so a state is
-- redeemed at most once; `expiresAt` is checked by the purge at each Connect, and the per-server cap is
-- rows, not a constraint. `serverRowId` is indexed because that purge and every Disconnect are scoped by
-- the server; `projectId` records the project the state was begun in, so the callback can check the
-- caller's permission without a second join.
--
-- Both tables cascade from the server row: a `ProjectMcpServer` is configuration, not history, so removing
-- it removes its sign-in and its half-finished sign-ins with it.
--
-- Additive: new columns with defaults/nulls and two new tables, so no existing row is rewritten.

-- AlterTable
ALTER TABLE "ProjectMcpServer" ADD COLUMN     "authKind" TEXT NOT NULL DEFAULT 'static',
ADD COLUMN     "oauthClientId" TEXT,
ADD COLUMN     "oauthGrant" TEXT,
ADD COLUMN     "oauthIssuer" TEXT,
ADD COLUMN     "oauthScope" TEXT;

-- CreateTable
CREATE TABLE "ProjectMcpOAuthSession" (
    "id" TEXT NOT NULL,
    "serverRowId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "encryptedEntry" TEXT,
    "encryptedAccessToken" TEXT,
    "accessTokenFingerprint" TEXT,
    "accessTokenExpiresAt" TIMESTAMP(3),
    "lastError" TEXT,
    "connectedById" TEXT,
    "connectedAt" TIMESTAMP(3),
    "lastRefreshAt" TIMESTAMP(3),
    "lastAttemptAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProjectMcpOAuthSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProjectMcpOAuthPending" (
    "id" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "serverRowId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "startedById" TEXT NOT NULL,
    "encryptedPending" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProjectMcpOAuthPending_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProjectMcpOAuthSession_serverRowId_key" ON "ProjectMcpOAuthSession"("serverRowId");

-- CreateIndex
CREATE UNIQUE INDEX "ProjectMcpOAuthPending_state_key" ON "ProjectMcpOAuthPending"("state");

-- CreateIndex
CREATE INDEX "ProjectMcpOAuthPending_serverRowId_idx" ON "ProjectMcpOAuthPending"("serverRowId");

-- AddForeignKey
ALTER TABLE "ProjectMcpOAuthSession" ADD CONSTRAINT "ProjectMcpOAuthSession_serverRowId_fkey" FOREIGN KEY ("serverRowId") REFERENCES "ProjectMcpServer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectMcpOAuthPending" ADD CONSTRAINT "ProjectMcpOAuthPending_serverRowId_fkey" FOREIGN KEY ("serverRowId") REFERENCES "ProjectMcpServer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

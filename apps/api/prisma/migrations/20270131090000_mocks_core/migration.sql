-- CreateTable
CREATE TABLE "Mock" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "ticketId" TEXT,
    "title" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "createdByType" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "latestVersion" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Mock_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MockVersion" (
    "id" TEXT NOT NULL,
    "mockId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "storageKey" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "jobId" TEXT,
    "toolCallId" TEXT,
    "createdByType" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiredAt" TIMESTAMP(3),

    CONSTRAINT "MockVersion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Mock_projectId_status_updatedAt_idx" ON "Mock"("projectId", "status", "updatedAt");

-- CreateIndex
CREATE INDEX "Mock_ticketId_idx" ON "Mock"("ticketId");

-- CreateIndex
CREATE UNIQUE INDEX "Mock_threadId_slug_key" ON "Mock"("threadId", "slug");

-- CreateIndex
CREATE UNIQUE INDEX "MockVersion_mockId_version_key" ON "MockVersion"("mockId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "MockVersion_jobId_toolCallId_key" ON "MockVersion"("jobId", "toolCallId");

-- AddForeignKey
ALTER TABLE "Mock" ADD CONSTRAINT "Mock_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "ChatThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MockVersion" ADD CONSTRAINT "MockVersion_mockId_fkey" FOREIGN KEY ("mockId") REFERENCES "Mock"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- mocks-core: give existing installations the `mock.create` key.
--
-- The seeder writes a role's entries when it creates it and never rewrites an unlocked role. The
-- update appends the key only when the role holds neither the key nor its `!`-denial, so a deliberate
-- denial survives, and running it again changes nothing. A mock row has no owner to compare when it
-- is created, hence the explicit key on `developer`. `owner`, `admin` and `project-admin` hold it
-- through `*`; `mock.read` needs no backfill because the project roles reach it through `*.read`.

UPDATE "Role"
SET "permissions" = "permissions" || jsonb_build_array('mock.create'),
    "updatedAt" = NOW()
WHERE "key" = 'developer'
  AND NOT "permissions" @> jsonb_build_array('mock.create')
  AND NOT "permissions" @> jsonb_build_array('!mock.create');

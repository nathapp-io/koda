-- Operator release watch (US-003): the repo's switch and the two tables it watches.
-- Additive: three columns on FleetRepo (defaulted or nullable) and two new tables with their
-- constraints. US-004 adds the environment routes, US-006 the poller that fills them.

-- AlterTable
ALTER TABLE "FleetRepo"
  ADD COLUMN "releaseWatch" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "releaseWatchDays" INTEGER NOT NULL DEFAULT 7,
  ADD COLUMN "releaseWatchEnabledAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "FleetRepoRelease" (
    "repoId" TEXT NOT NULL,
    "tag" TEXT,
    "taggedAt" TIMESTAMP(3),
    "unreleasedCommits" INTEGER NOT NULL,
    "oldestUnreleasedAt" TIMESTAMP(3),
    "checkedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FleetRepoRelease_pkey" PRIMARY KEY ("repoId")
);

-- CreateTable
CREATE TABLE "FleetEnvironment" (
    "id" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "versionField" TEXT NOT NULL DEFAULT 'version',
    "watchedFrom" TIMESTAMP(3) NOT NULL,
    "version" TEXT,
    "readAt" TIMESTAMP(3),
    "behindSince" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FleetEnvironment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FleetEnvironment_repoId_name_key" ON "FleetEnvironment"("repoId", "name");

-- AddForeignKey
ALTER TABLE "FleetRepoRelease" ADD CONSTRAINT "FleetRepoRelease_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "FleetRepo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FleetEnvironment" ADD CONSTRAINT "FleetEnvironment_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "FleetRepo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

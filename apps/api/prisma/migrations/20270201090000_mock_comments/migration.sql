-- CreateTable
CREATE TABLE "MockComment" (
    "id" TEXT NOT NULL,
    "mockId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "parentId" TEXT,
    "authorType" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "anchor" JSONB,
    "resolvedAt" TIMESTAMP(3),
    "resolvedByType" TEXT,
    "resolvedById" TEXT,
    "sentAt" TIMESTAMP(3),
    "sentMessageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "editedAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "MockComment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MockComment_mockId_parentId_createdAt_idx" ON "MockComment"("mockId", "parentId", "createdAt");

-- CreateIndex
CREATE INDEX "MockComment_mockId_resolvedAt_idx" ON "MockComment"("mockId", "resolvedAt");

-- AddForeignKey
ALTER TABLE "MockComment" ADD CONSTRAINT "MockComment_mockId_fkey" FOREIGN KEY ("mockId") REFERENCES "Mock"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MockComment" ADD CONSTRAINT "MockComment_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "MockComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- mock-comments: give existing installations the `mock.comment` key.
--
-- The seeder writes a role's entries when it creates it and never rewrites an unlocked role. The
-- update appends the key only when the role holds neither the key nor its `!`-denial, so a deliberate
-- denial survives, and running it again changes nothing. `developer` is the one role that names
-- `mock.create` literally; `owner`, `admin` and `project-admin` hold the new key through `*`.

UPDATE "Role"
SET "permissions" = "permissions" || jsonb_build_array('mock.comment'),
    "updatedAt" = NOW()
WHERE "key" = 'developer'
  AND NOT "permissions" @> jsonb_build_array('mock.comment')
  AND NOT "permissions" @> jsonb_build_array('!mock.comment');

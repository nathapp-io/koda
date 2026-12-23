-- AlterTable
ALTER TABLE "Mock" ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "approvedById" TEXT,
ADD COLUMN     "approvedByType" TEXT,
ADD COLUMN     "approvedVersion" INTEGER;

-- mock-approval-manage: give existing installations the `mock.approve` and `mock.manage` keys.
--
-- The seeder writes a role's entries when it creates it and never rewrites an unlocked role. The
-- update appends the own-row form of both keys only when the role holds neither key, its `.own`
-- form, nor a `!`-denial of either, so a deliberate denial survives, and running it again changes
-- nothing. `developer` is the one role that holds `thread.publish.own` (through `thread.*.own`);
-- `owner`, `admin` and `project-admin` hold the new keys through `*`.

UPDATE "Role"
SET "permissions" = "permissions" || jsonb_build_array('mock.approve.own', 'mock.manage.own'),
    "updatedAt" = NOW()
WHERE "key" = 'developer'
  AND NOT "permissions" @> jsonb_build_array('mock.approve')
  AND NOT "permissions" @> jsonb_build_array('mock.approve.own')
  AND NOT "permissions" @> jsonb_build_array('!mock.approve')
  AND NOT "permissions" @> jsonb_build_array('!mock.approve.own')
  AND NOT "permissions" @> jsonb_build_array('mock.manage')
  AND NOT "permissions" @> jsonb_build_array('mock.manage.own')
  AND NOT "permissions" @> jsonb_build_array('!mock.manage')
  AND NOT "permissions" @> jsonb_build_array('!mock.manage.own');

-- mock-workspace-threads: give existing installations the four `mock.workspace.*` keys.
--
-- The seeder writes a role's entries when it creates it and never rewrites an unlocked role. Each
-- update appends its key only when the `member` role holds neither the key nor its `!`-denial, so a
-- deliberate denial survives, and running it again changes nothing. `member` is the global role that
-- already holds the `thread.workspace.*` keys; `owner` and `admin` hold the new keys through `*`.

UPDATE "Role"
SET "permissions" = "permissions" || jsonb_build_array('mock.workspace.read'),
    "updatedAt" = NOW()
WHERE "key" = 'member'
  AND NOT "permissions" @> jsonb_build_array('mock.workspace.read')
  AND NOT "permissions" @> jsonb_build_array('!mock.workspace.read');

UPDATE "Role"
SET "permissions" = "permissions" || jsonb_build_array('mock.workspace.create'),
    "updatedAt" = NOW()
WHERE "key" = 'member'
  AND NOT "permissions" @> jsonb_build_array('mock.workspace.create')
  AND NOT "permissions" @> jsonb_build_array('!mock.workspace.create');

UPDATE "Role"
SET "permissions" = "permissions" || jsonb_build_array('mock.workspace.comment'),
    "updatedAt" = NOW()
WHERE "key" = 'member'
  AND NOT "permissions" @> jsonb_build_array('mock.workspace.comment')
  AND NOT "permissions" @> jsonb_build_array('!mock.workspace.comment');

UPDATE "Role"
SET "permissions" = "permissions" || jsonb_build_array('mock.workspace.manage'),
    "updatedAt" = NOW()
WHERE "key" = 'member'
  AND NOT "permissions" @> jsonb_build_array('mock.workspace.manage')
  AND NOT "permissions" @> jsonb_build_array('!mock.workspace.manage');

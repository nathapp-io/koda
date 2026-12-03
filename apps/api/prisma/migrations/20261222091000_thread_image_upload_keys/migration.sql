-- thread-images US-003: give existing installations the two image upload keys.
--
-- The seeder writes a role's entries when it creates it and never rewrites an unlocked role, so a
-- `developer` or `member` role stored before this story would keep a list without the upload key and
-- every upload would be refused for it. Each update appends its key only when the role holds neither
-- the key nor its `!`-denial, exactly like `20261130100000_developer_flow_answer_key`: a deliberate
-- denial survives, and running the migration again changes nothing.
--
-- `developer` sends through `thread.*.own`, which expands only over ownable keys, and an upload has no
-- owner row to compare — hence the explicit project key. `member` sends through
-- `thread.workspace.message.send.own`, so its workspace upload key is explicit too. `owner`, `admin`
-- and `project-admin` hold both through `*`; no other seeded role gets them.

UPDATE "Role"
SET "permissions" = "permissions" || jsonb_build_array('thread.image.upload'),
    "updatedAt" = NOW()
WHERE "key" = 'developer'
  AND NOT "permissions" @> jsonb_build_array('thread.image.upload')
  AND NOT "permissions" @> jsonb_build_array('!thread.image.upload');

UPDATE "Role"
SET "permissions" = "permissions" || jsonb_build_array('thread.workspace.image.upload'),
    "updatedAt" = NOW()
WHERE "key" = 'member'
  AND NOT "permissions" @> jsonb_build_array('thread.workspace.image.upload')
  AND NOT "permissions" @> jsonb_build_array('!thread.workspace.image.upload');

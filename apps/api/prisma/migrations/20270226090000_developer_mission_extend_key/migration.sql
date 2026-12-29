-- Missions limits: the developer system role gained `fleet.mission.extend` in code only. Unlocked system roles
-- keep local edits, so the key is appended only to a stored developer role that holds `fleet.mission.start` — by
-- its own name or through `fleet.mission.*` — and to no role that already holds the new key, by its own name or
-- through a wildcard that reaches it, and to no role that denies it, by `!fleet.mission.extend`,
-- `!fleet.mission.start`, `!fleet.mission.*`, `!fleet.*` or `!*` (an exclusion applies after every inclusion,
-- whatever its order).
UPDATE "Role"
SET "permissions" = "permissions" || '["fleet.mission.extend"]'::jsonb,
    "updatedAt" = NOW()
WHERE "key" = 'developer'
  AND jsonb_exists_any("permissions", ARRAY['fleet.mission.start', 'fleet.mission.*'])
  AND NOT jsonb_exists_any("permissions", ARRAY['fleet.mission.extend', 'fleet.mission.*', 'fleet.*', '*'])
  AND NOT jsonb_exists_any(
    "permissions",
    ARRAY['!fleet.mission.extend', '!fleet.mission.start', '!fleet.mission.*', '!fleet.*', '!*']
  );

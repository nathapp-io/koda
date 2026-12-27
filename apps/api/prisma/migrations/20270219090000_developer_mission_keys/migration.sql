-- Missions: the developer system role gained these keys in code only. Unlocked system roles keep local
-- edits, so each mission key is appended only where the role still holds the matching flow key, and never
-- where the role lacks it because the installation denied it with "!".
UPDATE "Role"
SET "permissions" = "permissions" || COALESCE((
      SELECT jsonb_agg(t.mission ORDER BY t.ord)
      FROM (VALUES (1, 'fleet.mission.create', 'fleet.flow.create'), (2, 'fleet.mission.start', 'fleet.flow.start'),
                   (3, 'fleet.mission.steer', 'fleet.flow.stop'), (4, 'fleet.mission.answer', 'fleet.flow.answer'))
        AS t(ord, mission, flow)
      WHERE "Role"."permissions" @> jsonb_build_array(t.flow)
        AND NOT "Role"."permissions" @> jsonb_build_array(t.mission)
        AND NOT "Role"."permissions" @> jsonb_build_array('!' || t.mission)
    ), '[]'::jsonb),
    "updatedAt" = NOW()
WHERE "key" = 'developer'
  AND EXISTS (
    SELECT 1
    FROM (VALUES ('fleet.mission.create', 'fleet.flow.create'), ('fleet.mission.start', 'fleet.flow.start'),
                 ('fleet.mission.steer', 'fleet.flow.stop'), ('fleet.mission.answer', 'fleet.flow.answer'))
      AS t(mission, flow)
    WHERE "Role"."permissions" @> jsonb_build_array(t.flow)
      AND NOT "Role"."permissions" @> jsonb_build_array(t.mission)
      AND NOT "Role"."permissions" @> jsonb_build_array('!' || t.mission)
  );

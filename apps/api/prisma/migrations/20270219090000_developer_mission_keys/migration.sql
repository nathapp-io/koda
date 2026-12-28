-- Missions: the developer system role gained these keys in code only. Unlocked system roles keep local
-- edits, so each mission key is appended only where the role holds the matching flow key, read as
-- entry-matcher.ts reads a role: included by the key or by "fleet.flow.*" (a role with "fleet.*" or "*"
-- already covers the mission keys), and excluded by none of the forms that reach it. Exclusions apply
-- after every inclusion, whatever their order. A mission key denied with "!" is never appended.
UPDATE "Role"
SET "permissions" = "permissions" || COALESCE((
      SELECT jsonb_agg(t.mission ORDER BY t.ord)
      FROM (VALUES (1, 'fleet.mission.create', 'fleet.flow.create'), (2, 'fleet.mission.start', 'fleet.flow.start'),
                   (3, 'fleet.mission.steer', 'fleet.flow.stop'), (4, 'fleet.mission.answer', 'fleet.flow.answer'))
        AS t(ord, mission, flow)
      WHERE jsonb_exists_any("Role"."permissions", ARRAY[t.flow, 'fleet.flow.*'])
        AND NOT jsonb_exists_any("Role"."permissions", ARRAY['!' || t.flow, '!fleet.flow.*', '!fleet.*', '!*'])
        AND NOT jsonb_exists_any("Role"."permissions", ARRAY[t.mission, '!' || t.mission])
    ), '[]'::jsonb),
    "updatedAt" = NOW()
WHERE "key" = 'developer'
  AND EXISTS (
    SELECT 1
    FROM (VALUES ('fleet.mission.create', 'fleet.flow.create'), ('fleet.mission.start', 'fleet.flow.start'),
                 ('fleet.mission.steer', 'fleet.flow.stop'), ('fleet.mission.answer', 'fleet.flow.answer'))
      AS t(mission, flow)
    WHERE jsonb_exists_any("Role"."permissions", ARRAY[t.flow, 'fleet.flow.*'])
      AND NOT jsonb_exists_any("Role"."permissions", ARRAY['!' || t.flow, '!fleet.flow.*', '!fleet.*', '!*'])
      AND NOT jsonb_exists_any("Role"."permissions", ARRAY[t.mission, '!' || t.mission])
  );

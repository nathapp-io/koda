---
"@nathapp/koda-api": patch
"@nathapp/koda-runner": patch
"@nathapp/fleet-protocol": patch
---

Flow SPEC_REVIEW, PRD_REVIEW and RULE steps now run nax's built-in `explore` agent by default (#707), and runners report whether their nax has it (`builtinExplore`).

Upgrade order: put nax 0.96.13 or later and koda-runner 0.5.16 on every runner before upgrading the API. An API on the new default stops each flow at its review step ("runner nax too old for built-in explore") while no enabled runner reports built-in explore. To upgrade the API first, set `FLEET_FLOW_REVIEW_AGENT=Explore` and keep a custom `~/.nax/agents/explore.md` (name `Explore`) on the runners; the check applies only to the built-in name. Remove the override once the runners are upgraded.

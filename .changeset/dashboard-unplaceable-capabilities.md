---
"@nathapp/koda-api": patch
---

"Needs attention" now flags a queued job when no runner can host it because it needs the built-in explore agent, or because it is a fix with rulings (#745). Before, such a job stayed queued with no warning.

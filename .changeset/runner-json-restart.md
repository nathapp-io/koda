---
"@nathapp/koda-runner": patch
---

A runner whose `runner.json` has a `capabilities` block with `"restart": true` now reports it, so the operator can restart that runner. Before, the field was dropped without a warning. Any other value than `true` is now a configuration error.

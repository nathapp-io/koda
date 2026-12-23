---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
---

A spec written in a chat thread can say `UI impact: none` or `UI impact: changes`. Starting a development flow for a spec that changes UI, or does not say, with no approved mock committed now shows a notice; it never blocks the start, and the flow records it. A mock can be aimed at chosen repositories of a multi-repository thread (Manage menu). The PRD review is told which mocks are committed, and koda records on the flow page any committed mock the spec names that the PRD no longer does. This release adds database migrations: `20270208090000_spec_ui_impact`, `20270209090000_mock_target_repos`, `20270210090000_flow_mock_gap` and `20270211090000_flow_mock_refs`.

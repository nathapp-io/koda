# 34 · Approval policies

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Compare inherited rules, edit scope and understand who will decide.

## Evidence and review

Both scopes expose subject, mode, timeout and decision rules. The pattern helper distinguishes an exact permission from a prefix. A refused create leaves the editor available, with Escape returning to its trigger.

| Synthetic entry | Browser captures |
|---|---|
| `/admin/approval-policies` | [390 px](../browser/34-0-390.png) · [1440 px](../browser/34-0-1440.png) |
| `/pulse/approval-policies` | [390 px](../browser/34-1-390.png) · [1440 px](../browser/34-1-1440.png) |

[Observations](../browser/34.json) · [Method and limitations](../browser/README.md) · [ApprovalPolicyDialog.vue](../../../../apps/web/components/approvals/ApprovalPolicyDialog.vue) · [approval-policies.vue](../../../../apps/web/pages/admin/approval-policies.vue) · [approval-policies.vue](../../../../apps/web/pages/%5Bproject%5D/approval-policies.vue)

10 Chromium cases across five widths. The related [approval-policy-list-region.spec.ts](../../../../apps/web/tests/components/approval-policy-list-region.spec.ts) suite passed 1 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-34.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 34-01 · P2 · An empty permission pattern can be submitted

Open New policy in either scope with the synthetic empty key catalog. Save without typing. Both POST requests carried an empty permissionPattern. The refusal was transient and no field was marked invalid. The result does not establish server acceptance.

**Retest** — Require a valid pattern before submission. When key lookup is unavailable, explain whether entry is possible. Associate errors, focus the pattern and preserve all other choices after rejection.

## Next session

2026-12-16 · Isolated review recorded. Use populated permission keys and inherited policies. Check effective approvers, precedence, conflicting rules and decision timeout before and after edits.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.

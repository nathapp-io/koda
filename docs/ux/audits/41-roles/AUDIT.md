# 41 · Roles

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Review permission matrix, edit bindings and confirm impact.

## Evidence and review

The creation dialog explains the immutable key, scope and order-sensitive entries. Empty submission keeps the editor open. Escape returns to New role.

| Synthetic entry | Browser captures |
|---|---|
| `/admin/roles` | [390 px](../browser/41-0-390.png) · [1440 px](../browser/41-0-1440.png) |

[Observations](../browser/41.json) · [Method and limitations](../browser/README.md) · [roles.vue](../../../../apps/web/pages/admin/roles.vue) · [RoleEditorDialog.vue](../../../../apps/web/components/RoleEditorDialog.vue) · [PermissionMatrix.vue](../../../../apps/web/components/PermissionMatrix.vue)

5 Chromium cases across five widths. The related [role-editor-dialog.spec.ts](../../../../apps/web/tests/components/role-editor-dialog.spec.ts) suite passed 24 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-41.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 41-01 · P2 · Role validation reports errors away from keyboard focus

Submit a blank new role. Key and Name show visual errors, yet the active element becomes BODY and no field reports aria-invalid. The wildcard entry also relies on a placeholder for identification.

**Retest** — Link instructions and errors to each field. Focus Key and guide correction in order. Give the free-form entry a persistent name and preserve existing permission selections on failure.

## Next session

2026-12-16 · Isolated review recorded. Verify inherited permissions, grant and exclusion order, read-only roles and the effect of changing a role already bound to users.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.

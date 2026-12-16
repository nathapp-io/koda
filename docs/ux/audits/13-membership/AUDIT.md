# 13 · Membership

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Invite, revoke and change member roles from project settings, verify access changes.

## Evidence and review

The members tab separates direct addition from invitations. A synthetic recipient and role enabled Send invite. Refusal left the entered email available for correction.

| Synthetic entry | Browser captures |
|---|---|
| `/pulse/settings?tab=members` | [390 px](../browser/13-0-390.png) · [1440 px](../browser/13-0-1440.png) |

[Observations](../browser/13.json) · [Method and limitations](../browser/README.md) · [ProjectMembersPanel.vue](../../../../apps/web/components/ProjectMembersPanel.vue) · [ProjectInvitesPanel.vue](../../../../apps/web/components/ProjectInvitesPanel.vue)

5 Chromium cases across five widths. The related [project-members-principals.spec.ts](../../../../apps/web/tests/components/project-members-principals.spec.ts) suite passed 24 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-13.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 13-01 · P2 · Empty agent and membership counts contradict the guidance

With no agents and no members the panel says every agent is already a member directly above No members yet. The available-choice count alone cannot distinguish an empty catalog from a fully assigned catalog.

**Retest** — Distinguish zero agents, no additional agents and failed listing. Show an authorized path to create an agent only when applicable.

### 13-02 · P3 · The two email fields lose their identity after typing

The existing-user and invite fields rely on placeholders. Neither has an associated label in the captured field metadata. The typed address replaces the only field-specific hint.

**Retest** — Keep persistent labels for existing-account email and invitation recipient. Check that their accessible names remain distinct while populated.

### 13-03 · P2 · Refused membership reads are presented as zero members

With member and role reads refused, the panel still says Members (0) and No members yet. The distinction matters to someone trying to verify who has access. The restricted case correctly hides the edit forms.

**Retest** — Distinguish unavailable membership from a successful empty list. Suppress the count until a successful response. Check separate permission loss, transport error and recovery paths.

## Next session

2026-12-16 · Isolated review recorded. Verify distinct account-exists, delivery unavailable, expired invitation, revoke and last-admin role change cases. Confirm access updates across tabs.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.

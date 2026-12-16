# 39 · Account

[Master index](../MASTER-PLAN.md) · 2026-12-16 · c774a679c · Blocked on live verification, unscored

**Task** — Edit profile, manage sessions, two-factor setup and recovery codes.

## Evidence and review

The tab walk reached Profile, Password, 2FA and Sessions. Password rules are visible before typing. All tab changes kept the same account URL. The synthetic account had no session rows and no available second-factor setup.

| Synthetic entry | Browser captures |
|---|---|
| `/settings/account` | [390 px](../browser/39-0-390.png) · [1440 px](../browser/39-0-1440.png) |

[Observations](../browser/39.json) · [Method and limitations](../browser/README.md) · [account.vue](../../../../apps/web/pages/settings/account.vue) · [AccountSessions.vue](../../../../apps/web/components/AccountSessions.vue) · [AccountTwoFactor.vue](../../../../apps/web/components/AccountTwoFactor.vue)

5 Chromium cases across five widths. The related [account-sessions.spec.ts](../../../../apps/web/tests/pages/account-sessions.spec.ts) suite passed 24 tests in the full web run. Browser observations and existing regression tests cover different states.

[Restricted view](../browser/restricted-39.json) · Empty grants and simulated refusals at 390 px.

## Findings and acceptance tests

### 39-01 · P3 · Account subsections cannot be resumed from the URL

Select Sessions after viewing Password and 2FA. The location remains /settings/account and Tabs initializes to Profile. Refresh or a shared link cannot restore the section being discussed.

**Retest** — Preserve only a validated section name in navigation state. Verify deep linking and reload without retaining form values, codes or transient setup screens.

## Next session

2026-12-16 · Isolated review recorded. Verify actual session rows, profile edits, recovery-code handling, revoking another session, active session protection and interrupted enrollment with test accounts.

No fixes applied. Record owner, decision, build and retest evidence here before closing findings.

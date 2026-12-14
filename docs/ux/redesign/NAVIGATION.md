# Consolidated navigation

Phase 7 completes the [workflow redesign](./GUIDED-DISPATCH.md).

## Problem

Inside a project the Knowledge and Fleet sections previously opened almost every tool at once. Run history and project settings could fall below a laptop viewport. Dispatch lacked a direct shortcut. Users had to expand Workspace to find Inbox.

## Destinations

- Keep the switcher above navigation and a single Inbox link outside collapsible groups. Its default destination still follows global decision permissions.
- Lead with Board, Threads and its create shortcut, Project search, Dispatch for authorized users, Run history and Repositories.
- Project tools group Labels, Agent accounts, project approvals and approval policies. Knowledge holds the specialist document, timeline, memory and code views. Fleet holds Flows, overview, analytics, schedules and budgets. Keep Settings visible.
- Preserve the global Workspace and Admin sections, project permission checks, personal threads and pinned threads. Expand Workspace on thread routes so All threads remains easy to find.
- Open the relevant group when entering a secondary route. Retain manual disclosure choices within the project. Show the active parent for ticket details, thread details, repository configuration and job logs.
- Keep keyboard access through native disclosures, the palette, the skip link and Escape. On narrow screens, include a drawer close control, keep the background out of the tab order and return focus on dismissal. Preserve the desktop preference across breakpoint changes.

## Verification

Check all primary links from a project, nested routes, switching projects, permission changes and palette destinations. Exercise keyboard navigation, drawer dismissal, small screens, both locales and the existing deep links. No redirects, service changes or stored preferences.

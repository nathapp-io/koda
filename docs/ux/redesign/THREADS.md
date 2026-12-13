# Unified threads

## Plan

1. Keep workspace and project visibility checks and existing detail and creation endpoints. Embed a shared audience selector and message-first composer on both history and new-thread routes. Keep drafts in memory under separate audience keys. Enter discussion by default, repository work from tickets.
2. Derive editable titles and repository identifiers locally. Prefer existing ticket suggestions. Keep the read-only default, attachments, skill snapshots, confirmations and cost controls.
3. Offer Auto and the individual Native or ACP models advertised by compatible runners. Never substitute another model for an explicit unavailable selection.
4. Provide searchable, paginated history of the caller's own personal and authorized project conversations. Keep project history and its team filters. Integrate sidebar shortcuts and session pins with the current layout.
5. Check web and API tests, English and Chinese copy, type checks, lint, build and browser behavior including narrow layouts. Verify that changing audiences never copies text, ticket data, files or elevated access.

## Boundaries

The preview's sample models and projects are replaced by discovery. Hosting remains a separate budget setting. Selecting another audience starts or restores a local draft. Existing conversations cannot change audience. Linked conversation transfers and saved account preferences are separate follow-ups.

## Implementation notes

- `GET /threads/history` returns one page of the caller’s own threads. It applies audience, lifecycle and title filters on the server. Project rows require both project and thread read access. The project-specific team lists keep their existing endpoints.
- `GET /threads/default-home` previews the same eligible hosting project that creation resolves. The composer sends the displayed slug explicitly and the API validates it again at creation.
- Native Auto uses the assigned runner’s configured default. Usage and turn-end events optionally report the resolved native model for cost attribution. Earlier runners and ACP sessions without a reported model retain the default label.
- The composer keeps drafts in tab memory per login, audience and ticket across in-app navigation. It restores completed attachment IDs and names, drops local previews and resets repository access to Read. Signing out or reloading clears drafts. The browser is asked to warn before unloading a draft. Failed initial sends retain the original client message ID for retry. A creation held for approval still opens the approval request without sending a message. A message held for approval must not be resent.
- Only plain first lines are suggested as titles. Sensitive-looking or structured text gets a localized generic title. A repository branch uses a ticket reference, an explicit title or an opaque ID. First messages never become Git refs. Suggestions are evaluated at validation time and remain editable on retries.
- Explicit ACP model and effort selections require one ready runner offering the pair. Auto with default effort works with older agent-only catalogs. Applying a choice keeps the selected agent even if availability changes.
- Project pins stay hidden until project and thread access are verified. Denied access removes them.
- Pins last for the current tab session. No draft or pin titles are written to browser storage.
- Existing S5b tests for a repository-first web default and the personal-only list page were updated to exercise the new audience-aware UX. The original personal-only API and repository workflow remain available.

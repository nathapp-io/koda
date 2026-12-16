# Isolated browser review · Features 09–47

[Master index](../MASTER-PLAN.md) · 2026-12-16 · main c774a679c

## What the evidence covers

The [probe](probe.cjs) runs one feature at a time against a temporary client build of the application. [Interactions](interact.cjs) drive task-specific actions. [Fixtures](fixtures.cjs) supply synthetic projects, users, entries, errors and permissions. Each numbered JSON file records the browser version, entry URLs, route after interaction, starting text, selected observations, focus, field metadata, request paths and errors. The captures show the viewport after interaction, before dismissal. Their filenames encode the feature number, zero-based entry number and CSS width. Earlier feature reports have their own probes.

- The 58 entries use Chromium 145.0.7632.6 at 390×844, 320×844, 768×900, 1280×900 and 1440×900. English/light ran at 390, 768 and 1440. Chinese/dark ran at 320 and 1280. These are desktop browser viewports. The tests pair language and theme, so they do not isolate the effects of either variable.
- The main pass ran 290 cases. Screenshots cover both English widths 390 and 1440. Initial overflow is measured on the document before interactions. Axe scans cover the last main region or the document when no main exists, then visible dialogs where present. Empty results are limited to enabled rules, rendered controls and the sampled states. They do not certify accessibility.
- The separate restricted pass ran 51 additional English/light cases at 390 across 35 features. It supplies a synthetic signed-in user with an empty permission set, permits the project shell and basic navigation reads, and refuses feature requests with 403. Files prefixed restricted record the initial UI only. These cases test client presentation under refusal. They cannot establish what any real account can access. Guest flows and application recovery have their own scenarios.
- Browser navigation is confined to audit.invalid and served by Playwright interception. No credentials, production data or live writes were used. The general fixture grants a broad set of keys inferred from client strings for UI coverage. It deliberately uses empty inventories in many cases. Token displays contain dummy text. Successful approval summaries, simulated refusals, session loss and delayed searches are controlled responses. Network error entries include intentionally refused requests. The live feed is disabled. Early captures may include background refresh refusals from the disconnected feed. These are excluded from product findings.
- The temporary build uses Nuxt client rendering, disables route crawling and replaces the angle brackets around token and feature placeholders with single angle quotation marks in copied locale files to satisfy the translation compiler. No application files were edited. This is not a deployment or a production build check.

## Replay

From the repository root, use installed workspace dependencies, Node 22 or later and the local Playwright browser. The build helper uses macOS sed. Supply an empty absolute directory. Appending feature numbers to the probe limits replay. Reruns overwrite evidence for the selected features.

```sh
build_dir=$(mktemp -d)
sh docs/ux/audits/browser/build.sh "$build_dir"
node docs/ux/audits/browser/probe.cjs "$build_dir"
RESTRICTED=1 node docs/ux/audits/browser/probe.cjs "$build_dir"
node docs/ux/audits/check.cjs
node docs/ux/audits/browser/check.cjs
```

## Verification boundary

The full web Jest run passed 8,088 tests across 664 suites. Jest warned that a worker needed forced termination during teardown. Each tracker references one relevant passing suite. Suite results are independent of the exploratory browser observations.

Live role transitions, SSR, external integrations, end-to-end mutations, physical touch devices, assistive technology, 200% zoom and production transport remain open. Some tasks are sampled only at entry, validation or refusal. The Next session section in each tracker names specific follow-ups. Reports remain unscored pending those checks.

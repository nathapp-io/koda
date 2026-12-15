# Agent Instructions

This file is auto-generated from `.nax/context.md`.
DO NOT EDIT MANUALLY — run `nax generate` to regenerate.

These instructions apply to all AI coding agents in this project.

---

## Project Metadata

> Auto-injected by `nax generate`

**Project:** `@nathapp/koda-cli`

**Language:** TypeScript

**Key dependencies:** @types/jest, jest, ts-jest, typescript

**Commands:** test: `npx turbo test test:tooling` | lint: `bunx turbo lint` | typecheck: `bunx turbo type-check`

---
# Koda CLI Context

This is the app-specific source-of-truth context for `apps/cli`.

## Role In The Monorepo

`apps/cli` is a thin terminal client for the Koda API.

It should:
- resolve user/agent context from flags, env vars, global config, and local project config
- call API operations through the generated client
- format output for humans and automation

It should not:
- reimplement API business rules
- fork API response semantics
- manually duplicate endpoint wiring that belongs in generated code

## Stack

- Commander.js 12
- generated client from `@hey-api/openapi-ts` with Axios runtime
- `conf` for persisted user config
- Jest for tests

## Architecture

Entry points and key files:
- `apps/cli/src/index.ts`: program registration and process lifecycle handling
- `apps/cli/src/config.ts`: global config, profiles, local `.koda/config.json`, and context resolution
- `src/commands/`: command modules
- `src/utils/`: output/error/auth helpers
- `src/generated/`: generated API client, source controlled but not hand-edited
- `apps/cli/src/commands/fleet-analytics.ts`, `fleet-ingest.ts`, `fleet-status.ts`: `koda fleet analytics …`, `koda fleet job analytics`,
  `koda fleet ingest …`, `koda fleet status`. Money arrives as 4-place strings from the API: print it as-is, never re-round or sum it.
  `fleet status` words attention items from their structured fields (`describeAttention`); the API sends no prose.

Command surface currently includes:
- login
- init
- config
- project
- ticket
- comment
- agent
- label
- kb

## Context Resolution

The CLI resolves context in this order where applicable:
- explicit flags
- `KODA_API_KEY` / `KODA_API_URL` / `KODA_PROJECT_SLUG` environment variables
- local project config from `.koda/config.json`
- selected profile from global config
- top-level global config in `~/.koda/config.json`
- default API URL fallback

Important implementation detail:
- the CLI supports a global `--cwd` option to change the working directory used for project config discovery

## Output And Exit Semantics

General rules:
- commands returning structured data should support `--json`
- machine consumers rely on stable JSON output
- API envelope unwrapping belongs in CLI helpers/utilities, not scattered ad hoc across commands
- keep exit codes intentional and consistent with existing command behavior

## Generated Client Rules

The generated client lives in `apps/cli/src/generated/`.

Rules:
- do not hand-edit files in `src/generated/`
- regenerate from the monorepo root after API contract changes
- prefer generated services and generated types over handwritten HTTP calls

Current generation flow:

```text
bun run api:export-spec
bun run generate
-> apps/cli/src/generated/
```

## Config Files

Global user config:
- `~/.koda/config.json` via `conf`

Project-local config:
- `.koda/config.json` discovered upward from the current working directory or `--cwd`

Current config concepts in code:
- `apiKey`
- `apiUrl`
- named `profiles`
- project-local `projectSlug`

## Testing Rules

- keep command behavior covered with Jest specs
- prefer testing command modules and config resolution over snapshot-heavy tests
- mock generated client boundaries rather than making real network calls
- nax acceptance: one generated file per feature, `apps/cli/.nax/features/<feature>/.nax-acceptance.test.ts`, holds every story's ACs as `it('AC-<n>: ...')` / `test('AC-<n>: ...')`. It is written for bun's test runner (`bun:test`, `mock.module`), and the CLI jest `testRegex` only matches `*.spec.ts`, so `bun run test` never runs it. nax runs it with its default acceptance command; run it from `apps/cli` the same way: `bun test .nax/features/<feature>/.nax-acceptance.test.ts --timeout=60000 -t "AC-<a>:|AC-<b>:"`, filtered to your story's AC ids (listed per `storyId` in the repo-root `.nax/features/<feature>/acceptance-refined.json`). Keep the trailing colon so `AC-1` does not also match `AC-10`. Never copy the file into `src/`, never rename it to `.spec.ts`, never edit it, and never change the jest `testRegex` to run it.

Useful scripts:
- `bun run test`
- `bun run type-check`
- `bun run lint`

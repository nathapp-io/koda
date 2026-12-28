# Koda Architecture

## Overview

Koda is a Bun-managed Turborepo monorepo for developer ticket tracking and coordinating work between humans and AI agents. It contains four applications and two shared workspace packages:

- `apps/api`: NestJS 12 + Fastify REST API and system of record
- `apps/web`: Nuxt 4 SSR web app for human users
- `apps/cli`: Commander.js CLI for API-backed terminal workflows
- `apps/runner`: Bun-only fleet runner daemon that executes jobs dispatched by the API on host checkouts
- `packages/eslint-config`: shared lint presets
- `packages/typescript-config`: shared TypeScript presets

The API owns domain rules, persistence, auth, state transitions, and OpenAPI. The web app and CLI are API clients and should stay thin. The runner is an execution component: it communicates with the API's runner endpoints, runs jobs on its host checkout, and reports progress and results; it does not own business rules.

## Monorepo Layout

```text
koda/
├── apps/
│   ├── api/
│   ├── cli/
│   ├── runner/
│   └── web/
├── packages/
│   ├── eslint-config/
│   └── typescript-config/
├── docs/
├── .nax/
│   ├── context.md
│   └── mono/apps/{api,cli,runner,web}/context.md
├── openapi.json
├── package.json
├── turbo.json
└── tsconfig.base.json
```

## Runtime Architecture

### API

`apps/api` is the core backend.

Key responsibilities:
- authentication for humans and agents
- project, ticket, comment, label, agent, and ticket-link CRUD
- ticket workflow enforcement
- webhook dispatch and CI webhook intake
- knowledge-base storage and retrieval
- OpenAPI export for downstream clients
- i18n-backed API responses

Bootstrap details from code:
- `AppFactory.createFastifyApp()` creates the server
- global auth is wired with `CombinedAuthGuard`
- global prefix/pipes/filters/guards are registered during bootstrap
- Swagger UI is enabled in development
- a Fastify `preParsing` hook normalizes empty JSON bodies to `{}`

Top-level module composition in [`apps/api/src/app.module.ts`](../apps/api/src/app.module.ts):
- `ConfigModule` loads app/auth/database/rag config with validation
- `I18nCoreModule` serves `en` and `zh` JSON translations
- `PrismaModule` provides the shared Prisma client
- `ThrottlerModule` adds rate limiting
- feature modules: `Auth`, `Agents`, `Projects`, `Tickets`, `Comments`, `Labels`, `TicketLinks`, `Health`, `Rag`, `Webhook`, `CiWebhook`

#### Pagination

List endpoints that page take `current` (1-based, default 1) and `size` (1-100, default 20) through a query DTO that extends `KodaPageQuery` (`apps/api/src/common/dto/koda-page.query.ts`), and return `{ total, current, size, hasNext, hasPrev, records }`. The global ValidationPipe does not transform, so controllers pass the raw query through `parseQuery()` and return `toPageResult(page)`. Paged today: tickets, memory.

The timeline (`GET /projects/:slug/timeline`) is the exception: an append-only feed merged from three tables, paged by an opaque `(createdAt, id)` keyset cursor (`limit` 1-100, response `{ events, nextCursor? }`). `/context` reads at most 20 recent events. Comments, labels, agents and links return plain arrays.

### Web

`apps/web` is a Nuxt 4 SSR application.

Key responsibilities:
- human login and registration
- project and ticket browsing
- board and detail workflows
- agent, KB, and label management UI
- SSR-safe proxying of browser requests to the API
- client-side i18n and UI state

Architecture details:
- file-based routing under `pages/`
- shared UI in `components/`
- API access via `useApi()`
- auth/session handling via `useAuth()`
- global auth gate in `middleware/auth.global.ts`
- `routeRules` proxy `/api/**` through Nuxt to the API host

Important architecture note:
- the web generated client was intentionally dropped
- `apps/web/generated` does not exist by design
- the web app talks to the API through Nuxt-native composables like [`useApi.ts`](../apps/web/composables/useApi.ts)
- this is the preferred approach because Nuxt handles API access, SSR, cookies, and proxying better in this app

### CLI

`apps/cli` is a thin terminal client intended for agents and scriptable workflows.

Key responsibilities:
- expose project/ticket/comment/agent/label/KB commands
- list stored secrets, metadata only (`koda secret list`), and ask for their CI copies to be written again (`koda secret sync`)
- resolve auth and project context from flags, env, global config, and local `.koda/config.json`
- format output for humans and machine consumers
- call only API-backed operations

Architecture details:
- `src/index.ts` registers all commands and global process handling
- command modules under `src/commands/`
- auth/context discovery in [`apps/cli/src/config.ts`](../apps/cli/src/config.ts)
- generated API client under `apps/cli/src/generated/`
- output/error helpers under `src/utils/`

### Runner

`apps/runner` (`@nathapp/koda-runner`) is the fleet execution daemon. Unlike the web and CLI, it does not provide a user-facing interface or implement Koda's domain rules. It enrolls with the API, polls `POST /fleet/runner/sync`, executes assigned jobs on a host checkout, and reports progress, verdicts, logs, and run bundles.

Key architectural boundaries:
- API communication is centralized in the runner's sync/client layer; other components produce journal events or uploads through injected transports.
- A local SQLite journal records job events before they are sent, supporting retries and recovery.
- Job supervision and execution are separate: the supervisor manages job lifecycle while executors handle checkout and job-specific work.
- The runner uses NAX to perform work and derives outcomes from NAX status and artifacts, not process exit codes.
- Runner credentials and host capabilities are handled by the daemon and supplied to jobs only through constrained mechanisms; the runner does not own business policy.

The runner is Bun-only (including `bun:sqlite` and `Bun.spawn`) and is compiled with `bun build --compile`. See [runner context](../.nax/mono/apps/runner/context.md) for the detailed module map and operational invariants.

## Domain Model

Prisma schema lives in [`apps/api/prisma/schema.prisma`](../apps/api/prisma/schema.prisma).

Core entities:
- `User`: human accounts authenticated by email/password
- `Agent`: automation identities authenticated by API key hash
- `Project`: top-level container for tickets and integrations
- `Ticket`: primary work item with project-scoped ticket number
- `Comment`: discussion and workflow-required comments
- `Label` and `TicketLabel`: tagging system
- `TicketActivity`: audit trail for ticket changes
- `TicketLink`: external links such as GitHub/GitLab references
- `Webhook`: outbound integration subscriptions
- `AgentRoleEntry` and `AgentCapabilityEntry`: normalized agent metadata

Key data-model rules reflected in code/docs:
- Prisma enums are not used (historical SQLite constraint; conversion is tracked debt); TypeScript enums/constants live in `apps/api/src/common/enums.ts`
- ticket numbers are project-scoped and allocated in an API transaction
- soft deletes are used for projects and tickets
- ticket references are human-readable as `<PROJECT_KEY>-<number>`

## Request and Data Flow

### Human Web Flow

1. Browser requests a Nuxt page.
2. Nuxt middleware checks auth state.
3. Client or SSR code calls `/api/...` on the same origin.
4. Nuxt proxies the request to the API service.
5. API enforces auth, business rules, and persistence.
6. Responses return in `JsonResponse` envelopes and are unwrapped in the web layer.

### CLI / Agent Flow

1. Command parses flags in `apps/cli/src/index.ts`.
2. CLI resolves context from flags, local project config, profiles, and global config.
3. CLI configures the generated OpenAPI client.
4. CLI calls the API.
5. CLI unwraps the `JsonResponse` envelope and prints JSON or formatted output.

### Fleet Job Flow

1. A fleet job is dispatched and made available by the API.
2. The runner enrolls and polls `POST /fleet/runner/sync`, receiving assigned work and lease-scoped credentials.
3. The runner prepares an isolated job workspace and starts the appropriate NAX or config-job flow.
4. Job lifecycle events are journaled locally and synchronized to the API; log streams and run bundles use upload transports.
5. The runner reports the final verdict, and the API remains the authority for job state and business decisions.

The runner is designed to recover and re-adopt eligible jobs after restart. Job execution is host-side, so runner trust, capabilities, filesystem boundaries and process handling are part of the execution boundary.

### Fleet Mission Flow

A mission builds a plan file phase after phase on `mission/<name>` (`apps/api/src/fleet/missions/`, guide:
[missions](guides/missions.md)). One approval (`fleet.mission.start`) starts it. A ticker in the API is its only
engine: it turns a finished phase job into a phase, applies the stop rules and dispatches the next `PHASE` job, claiming
each phase in the database before the job exists. The runner (`apps/runner/src/executor/phase-job/`) runs the agent in
a clone of the job's own, ends what the agent left (the job's process group, whatever works inside the clone, and what
nax registered), checks the protected paths and runs the gates, ends what they left the same way, and only then asks for
a write token and pushes the branch from a mirror the agent cannot reach. A process detached from all three survives.
koda does not yet open, review or merge a pull request.

## Module Relationships Inside API

Core modules:
- `AuthModule` and `CombinedAuthGuard` provide shared security across controllers
- `TicketsModule` imports `RagModule` and `WebhookModule`
- `RagModule` selects an optimization strategy at runtime based on config
- `WebhookModule` contains both CRUD and dispatch logic
- `CiWebhookModule` handles inbound CI events that can update ticket state

Memory and context modules (ADR-001):
- `OutboxModule` — durable outbox on `@nathapp/nestjs-outbox` (`PrismaOutboxStore`, `FanOutPublisher`); relay polls every 1 s with leases and capped exponential backoff (2 s base, 5 min cap, 8 attempts → `dead`); fan-out handlers for ticket_event / agent_event / document_indexed / graphify_import / code_commit / webhook_delivery
- `KodaDomainWriterModule` — single canonical write gateway for agent-initiated ticket, agent, and decision events
- `EventsModule` — TicketEvent / AgentEvent / DecisionEvent services and repositories
- `MemoryModule` — semantic memory items, governance, extraction, timeline
- `EntityGraphModule` — entity nodes/links; IncrementalGraphDiffService
- `CodeIntelModule` — AstIndexService, ImpactAnalysisService, CodeCommitOutboxHandler; Symbol index
- `ContextModule` — ContextBuilderService (shared agent context assembly); ContextController
- `PolicyModule` — PolicyGateService with 6 gates (Isolation, Provenance, TruthConsistency, Write, GraphifyEnabled, TokenBudget)
- `MonitoringModule` — SloDashboardService; MemoryQueryMetric

This keeps business rules centralized in the API while still allowing feature modules to collaborate.

## Auth Architecture

Two principal types exist:
- humans: JWT-based auth
- agents: API key auth via deterministic HMAC hash lookup

Request handling pattern:
- `CombinedAuthGuard` tries JWT first and can fall back to agent API key auth
- public routes opt out explicitly
- API controllers/services can distinguish actor type for audit and ownership behavior

### Users, registration and membership (Track 1 Slice 4)

- **Registration is closed by default** (`REGISTRATION_ENABLED=false`). The first
  user to register on an empty database becomes global `ADMIN`; the check and the
  insert run in one transaction behind a Postgres advisory lock
  (`src/common/utils/advisory-lock.ts`), so concurrent first registrations produce
  exactly one admin. `GET /auth/registration-status` (public) reports `{ open }`.
- **Global admins manage users** under `/admin/users` (list, create with a
  temporary password, change role, disable). There is no deletion. Disabling or
  changing a role bumps `tokenVersion` and invalidates the per-user auth-state
  cache, so outstanding access and refresh tokens stop working on the next request.
  The last active global admin cannot be demoted or disabled, and nobody can
  demote or disable themselves.
- **Project membership** lives under `/projects/:slug/members`. Any member can
  list; a global admin or a project `ADMIN` can add (by email of an existing
  user), change roles (`ADMIN | DEVELOPER | VIEWER`) and remove. A change that
  would leave a project with no `ADMIN` member is refused unless a global admin
  makes it. Membership is read live on every request (never cached).
- **CLI**: `koda user …` and member writes need a user access token
  (`KODA_API_KEY=<token>`); agent API keys never hold the global `ADMIN` authority.

### Live updates (Track 1 Slice 5)

- **Source**: `TicketLiveSubscriber` (`apps/api/src/live/`) is one more handler on the
  outbox fan-out for `ticket_event`. It maps the action (`TICKET_CREATED`, `TICKET_UPDATED`,
  `status_changed`, `assigned`, `COMMENT_ADDED`, `TICKET_DELETED`) to a content-free
  `LiveEvent` and publishes it on the in-process `ProjectEventBus`. Latency is the relay
  poll (1 s) plus the batch ahead of it; delivery is at-least-once, and clients drop
  duplicates by event id.
- **Stream**: `GET /projects/:slug/events` (SSE, browser users only, project members only,
  at most 5 streams per user). It sends `ready`, then `ticket` events, and a `ping` every
  `LIVE_HEARTBEAT_MS` (25 s) after re-checking the token (`tokenVersion`, `disabled`, 60 s
  cache) and membership (live). It closes on lost access and at token expiry. Excluded
  from `openapi.json`.
- **Web**: `server/api/projects/[slug]/events.get.ts` proxies the stream and aborts the
  upstream request when the browser disconnects (the catch-all proxy cannot).
  `useProjectEvents` wraps `EventSource` with dedupe, resync-on-reconnect and
  auth-refresh backoff. The board and ticket detail refetch silently (never through
  `useAsyncData` `refresh()`).
- **Single instance**: the bus is in memory; a multi-instance API would need a shared bus.

## Secret Store

Secret values live in an external secret store. koda's secret records hold no value and no ciphertext: only a secret's metadata (name, level, scope, delivery choices) and the store id and key its value is filed under. The API reaches a store through the `SecretValueStore` contract (`apps/api/src/fleet/secrets/store/`: `put`, `get`, `delete`, `health`), which a new store implements; OpenBao (KV version 2) is the adapter shipped. Stores and level bindings come from `KODA_SECRET_STORES_FILE` or `KODA_SECRET_STORES`, never from the database, so they change only with a restart. No route returns a value to a person or an API client, and koda never falls back to a cached one when a store is down or locked. There are three paths out. Job variables: the runner that holds a job asks for them through the runner sync, gets the values in that sync response, never in a stored command, and sets them in the environment of the nax process. A repository or project thread in Ask or Full mode with the native agent uses the same exchange at every session start, and the runner sets the values for the session's shell commands only. A project thread's scope is its project and global, never one repository, and a session whose values cannot be read does not start. A value a thread prints is stored with its messages. Masked variables: a `standard` secret with a list of hosts reaches a RUN or AGENT job, or the fix step of a FIX job, as a name and hosts only, which the runner adds to the job's nax profile. nax asks the runner for the value by name over the job's socket, the runner answers only for names that profile lists and asks the API through the sync each time, and nax's sandbox puts the value into HTTPS requests to those hosts. The command itself sees a stand-in, and the value is in no profile, environment variable or file. CI copies: the API writes a value to a forge, as described below. Set-up: [`guides/secret-store-openbao.md`](guides/secret-store-openbao.md).

### CI copies

A secret can be copied to GitHub repository or environment secrets and to GitLab project variables (`apps/api/src/fleet/ci-sync/`). The API keeps each copy equal to the stored value with a reconciler.

- **Desired state**: a `SecretCiTarget` row says what a destination should hold: the secret's current version, or nothing (the target is being removed, or the secret is deleted or disabled). Every change raises the row's revision. The row holds no value and no token.
- **Outbox event**: the change records a `secret_ci_sync` event, which names only the target, in the same transaction. The subscriber runs the reconciler for it.
- **Lease**: one run at a time per target. Store and forge calls happen outside transactions. A run marks the copy unconfirmed before it writes, and records success only if the target and its secret did not change meanwhile.
- **Retries**: a temporary failure goes back to the outbox only while the target has been failing for less than 2 minutes. After that it is recorded and left to the sweep, so that an unreachable forge does not hold the relay, which works one event at a time.
- **Sweep**: every 10 minutes, up to 25 targets left behind (a temporary failure, an unfinished removal, a copy that is not up to date) are queued again. Permanent failures wait for a person, except those of removals.

A failure is stored as one fixed word, never as text from a forge. GitHub values are sealed to the destination's public key and written with a token minted for that one repository and permission. GitLab values go to masked and hidden variables, written with the repository's CI sync token.

## Ticket Workflow Architecture

The ticket lifecycle is enforced in the API rather than in the UI or CLI.

Main statuses:
- `CREATED`
- `VERIFIED`
- `IN_PROGRESS`
- `VERIFY_FIX`
- `CLOSED`
- `REJECTED`

Transition validation lives under `apps/api/src/tickets/state-machine/` so all clients share the same workflow rules.

## Knowledge Base / RAG

The RAG subsystem lives in `apps/api/src/rag/`.

Responsibilities:
- ingest project knowledge documents
- create embeddings through a provider abstraction
- search for relevant context
- optimize search storage through pluggable strategies

Strategy selection is config-driven:
- `counter`
- `cron`
- `manual`

As of Phase 2, RAG is extended by `HybridRetrieverService` which fuses vector, lexical, entity,
and recency signals with intent-weighted scoring. Direct use of `RagService.searchKnowledgeBase()`
is deprecated for agent context assembly in favour of `ContextBuilderService.getProjectContext()`.

## Memory Architecture

Koda implements a layered memory system defined in ADR-001 and detailed in `docs/adr/ADR-001-layered-memory-architecture.md`.

### Canonical stores (source of truth)

All of the following are Prisma-managed tables with `projectId` FK and `onDelete: Cascade`:

| Table | Purpose |
|-------|---------|
| `TicketEvent` | Canonical record of every ticket state change |
| `AgentEvent` | Canonical record of agent actions within a project |
| `DecisionEvent` | Canonical record of agent approval/rejection decisions |
| `OutboxEvent` | Durable outbox for fan-out to derived stores |

### Derived stores (non-authoritative)

| Table / Store | Purpose |
|---------------|---------|
| `MemoryItem` | Semantic memory items extracted from events |
| `EntityNode` / `EntityLink` | Entity graph nodes and typed relationships |
| `GraphNode` / `GraphLink` | Graphify-imported knowledge graph |
| `Symbol` | AST-indexed code symbols for code-intel |
| LanceDB (external) | Vector embeddings for hybrid retrieval |

Derived stores can be rebuilt from canonical stores without loss of authoritative truth.

### Write path

```
Client request
  → Controller (validates slug → projectId)
  → TicketsService / CommentsService / KodaDomainWriter
  → Prisma (canonical write — must succeed)
  → TicketEventService.create()     (same transaction as the business write — failure is fatal)
  → OutboxService.record()          (same transaction as the write)
```

The outbox relay (`OutboxRelay`, from `@nathapp/nestjs-outbox`) claims due rows and publishes them through `FanOutPublisher` to:
- `MemoryExtractionHandler` → `MemoryItem` upsert
- `EntityGraphOutboxHandler` → entity graph update
- `CodeCommitOutboxHandler` → `Symbol` index update

A handler failure retries the whole event, so every handler must be idempotent. Admin: `GET /admin/outbox?status=pending|processing|published|dead`, `POST /admin/outbox/:id/retry` (dead or pending only). `OUTBOX_RELAY_ENABLED` overrides the default (on, except under `NODE_ENV=test`).

### Context assembly

`ContextBuilderService` (`src/context/`) provides the single shared context contract for all
agents. It composes:
1. Canonical state (tickets, agents, project metadata)
2. Semantic memory (`MemoryItem`)
3. Hybrid retrieval (`HybridRetrieverService` — vector + lexical + entity + recency fusion)
4. Entity graph paths (`EntityGraphService`)
5. Code-intel impact analysis (`ImpactAnalysisService`)

`PolicyGateService` enforces six gates before context is returned: Isolation, Provenance,
TruthConsistency, Write, GraphifyEnabled, TokenBudget.

### Phase roadmap

See `docs/specs/SPEC-0XX-memory-roadmap-overview.md` and the individual `SPEC-00N` files for
the phased delivery plan (Phases 0–5).

## Integration Surfaces

Outbound integrations:
- webhook dispatch from the API when subscribed events occur

Inbound integrations:
- CI webhook receiver for external pipelines/tools to report back into Koda
- ticket links for external provider URLs

## Build, Test, and Generation Pipeline

Root orchestration is defined in [`package.json`](../package.json) and [`turbo.json`](../turbo.json).

Important commands:
- `bun run build`: turbo build for all workspaces
- `bun run dev`: turbo dev for all apps
- `bun run test`: turbo test
- `bun run lint`: turbo lint
- `bun run type-check`: turbo type-check
- `bun run api:export-spec`: build API, then export `openapi.json`
- `bun run generate`: export spec, then regenerate the CLI client

Important architecture note:
- `bun run generate` intentionally regenerates only `openapi.json` and `apps/cli/src/generated/`
- web client generation was deliberately removed because the web app uses Nuxt-native composables instead of a generated client

## Context File Architecture

For Codex/NAX context authoring, this repo uses monorepo-scoped source files:
- root shared instructions live in `.nax/context.md`
- app-specific instructions live in `.nax/mono/apps/<app>/context.md`

Those `context.md` files are the source-of-truth equivalents for generated `AGENTS.md` files. In this repo, app-level context should not be placed directly inside `apps/*`; it belongs under `.nax/mono/apps/*/context.md`.

## Practical Guidance For Future Changes

- put business rules in the API, not the web or CLI
- regenerate `openapi.json` and the CLI client after API contract changes
- do not edit generated client files manually
- keep web and API i18n in sync, but treat them as separate systems
- update `.nax/context.md` and `.nax/mono/apps/*/context.md` when architecture or workflow rules materially change

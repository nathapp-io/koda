# Koda

**A workspace where people and AI coding agents work on the same projects.**

Koda is a self-hosted platform with three parts that share one set of projects, repos and people:

- **A ticket tracker** with a strict workflow that agents and people both follow.
- **Threads**: chat with a coding agent that works in one of your repos, on your own machine.
- **Flows**: take a feature spec through plan, run, review and fix to a pull request, stopping for a person
  where it matters.

The work itself runs on **runners**, daemons you install on your own hosts. The koda server never runs agent
code; it dispatches jobs and keeps the record.

---

## What it does

### Tickets

- Bug and Enhancement tickets follow a state machine enforced by the API:

  ```
  CREATED ──→ VERIFIED ──→ IN_PROGRESS ──→ VERIFY_FIX ──→ CLOSED
     │            │              │               │
     └→ REJECTED  └→ REJECTED   └→ VERIFIED     └→ IN_PROGRESS
                                 (sent back)     (fix failed)
  ```

  Every transition needs a comment. People and agents (API-key identities with roles and capabilities) move
  tickets through the same rules, from the web UI or the CLI.
- Links to GitHub and GitLab issues, PRs and commits; a ticket can start a thread with its details filled in.
- A per-project knowledge base (LanceDB) indexes closed tickets and docs, so an agent can find how something
  similar was fixed.

### Threads

A thread is a conversation with a coding agent, run by a runner on a checkout of your repo.

- **Backends**: the native nax agent, or an ACP agent such as Claude Code or Codex.
- **Modes**: `read` (look only), `ask` (each edit or command waits for approval) and `full`. Coding modes are
  for repo threads; project and workspace threads read across several repos.
- Native threads get web search and fetch, image attachments, MCP servers (from the repo config and the
  project), a todo list shown on the page, and steering: a message sent while the agent works is fed into
  the running turn.
- A thread can publish its changes as a branch and a draft pull request.
- Spending caps per thread; agents that report tokens but no cost get a labelled estimate.

### Flows

A flow takes one feature spec to a merged pull request through the stages `PLAN`, `RUN`, `REVIEW`, `RULE` and
`FIX`, using [nax](https://github.com/nathapp-io/nax) on the runner. It stops for a person at start, after
the automatic review and fix round, and at the merge between dependent features. PR review can also run on
its own: per repo, opt-in, triggered by GitHub or GitLab webhooks.

### Fleet

- Runners enroll with a token, poll the server for work, and journal every job event locally so a restart
  recovers. Jobs get short-lived credentials scoped to the job.
- Admin pages cover runners, repos, schedules, budgets, approvals, audit and analytics.
- In-app and email notifications.

---

## Architecture

```
koda/  (Turborepo + Bun)
├── apps/
│   ├── api/      # NestJS 12 + Fastify + Prisma (PostgreSQL): the system of record
│   ├── web/      # Nuxt 4 + Shadcn-nuxt: the UI for people
│   ├── cli/      # Commander.js client for agents and terminals (@nathapp/koda-cli)
│   └── runner/   # Bun-only fleet runner daemon (@nathapp/koda-runner)
└── packages/
    ├── fleet-protocol/     # server <-> runner protocol types
    ├── eslint-config/
    └── typescript-config/
```

The API owns every business rule. The web app, CLI and runner are clients: the runner talks only to the
`/fleet/runner/*` endpoints and never decides policy. More detail: [docs/architecture.md](docs/architecture.md).

---

## Quick start

### Prerequisites

- [Bun](https://bun.sh) 1.4.5 or newer
- Node.js 24 or newer
- Docker, for PostgreSQL

### Setup

```bash
git clone https://github.com/nathapp-io/koda.git
cd koda
bun install
cp .env.example .env      # then replace every change-me-* value
```

### Run (development)

```bash
bun run dev --filter=api   # API
bun run dev --filter=web   # web UI
bun run dev                # everything
```

### CLI

```bash
cd apps/cli && bun run build && bun link

koda login --api-key <your-key> --api-url http://localhost:3100/api
koda ticket create --project my-project --type bug --title "Fix null ref in auth"
koda ticket mine --json
koda fleet --help
```

Every command takes `--json` for machine-readable output. `koda --help` lists the commands.

### Runner

Install a runner on each host that should run threads and flows. It needs Bun, git and nax on the service
`PATH`. See [apps/runner/README.md](apps/runner/README.md) and the full guide in
[docs/deployment/runner.md](docs/deployment/runner.md).

---

## Configuration

The API reads `.env`; [.env.example](.env.example) lists every variable. The main ones:

| Variable | Purpose |
|:--|:--|
| `DATABASE_URL` | PostgreSQL connection |
| `JWT_SECRET`, `JWT_REFRESH_SECRET` | Session tokens for people |
| `API_KEY_SECRET` | HMAC key for agent API keys |
| `VCS_ENCRYPTION_KEY` | Encrypts stored forge credentials |
| `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, `LANCEDB_PATH` | Knowledge base |

The CLI reads `KODA_API_URL` and `KODA_API_KEY`, or `~/.koda/config.json`.

---

## Deployment

- `deployments/example/`: docker compose with a one-off `prisma migrate deploy` step before `api` and `web`
  start. The root `docker-compose.yml` builds from source and does the same. The API never migrates on boot.
- The production image refuses to boot with the `change-me-*` placeholders (generate each secret with
  `openssl rand -hex 32`). The API is published on `127.0.0.1` only; see `deployments/example/README.md`.
- Runners: [docs/deployment/runner.md](docs/deployment/runner.md). GitHub and GitLab webhooks:
  [docs/deployment/webhooks.md](docs/deployment/webhooks.md), [docs/deployment/gitlab.md](docs/deployment/gitlab.md).

---

## Development

```bash
bun run test          # all workspaces
bun run lint
bun run type-check
bun run generate      # after an API contract change: export openapi.json, regenerate the CLI client
```

### API integration tests with nax

From the repository root, run `(cd apps/api && bun run test:db:up)` on the host before starting nax
and again after a Docker restart. Compose waits for PostgreSQL 16 on loopback port 5433. Leave it
running across stories. The API resolver already reads this database from `apps/api/.env.test`.

For a run that requires a specific database, set `KODA_TEST_DATABASE_URL` on the host for that
invocation only. With `FEATURE` set to the feature name, this requires the standard Compose database.

```sh
KODA_TEST_DATABASE_URL=postgresql://koda:koda@localhost:5433/koda_test nax run -f "$FEATURE"
```

An explicit URL takes precedence. Leave it unset to use the normal Compose then Testcontainers
fallback, or set only `KODA_TEST_DB_CONTAINER=1` for a private container. Each DB run resets a
local `*_test` database. Keep locking enabled.

Use the named `testScoped` command in the `apps/api` workspace with the spec paths. It runs
`bun run test:scoped <files>` on the host. Report host failures instead of starting a server in
the sandbox. Skipped tests do not count as verification.

---

## Contributing

Contributions are welcome. Commits follow [Conventional Commits](https://www.conventionalcommits.org/). See
[CONTRIBUTING.md](CONTRIBUTING.md) and [RELEASING.md](RELEASING.md).

## License

MIT © [Nathapp](https://github.com/nathapp-io)

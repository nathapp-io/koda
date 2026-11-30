# Runner: probe ACP agents out of process, load the agent SDK on first thread

Status: PARKED 2026-11-29 by the owner. Not built. The saving (~38 MiB per runner in source mode, ~13 MiB compiled,
and only until the first thread job after a restart) does not justify a child-process protocol today.
Reopen if any of these hold:
- runner idle memory becomes a real constraint (for example koda-prod and koda-test both on one Mac and squeezed);
- the capability probe runs more often than every 600 s;
- the runner moves to a smaller host (a VM or a small box).

Independent of this doc: the runner's nax-agent pin (0.92.15 when this was written) should be bumped on its own, and
the three startup imports in section 2 switched to the light entries in the same change. Done since: the pin is
0.94.5 and the runner imports `@nathapp/nax-agent/credentials`, `/runtime` and `/redact`.

Origin: nathapp-io/nax#3079 (light subpath exports, shipped in nax-agent 0.94.3) and its koda follow-up.

## Intent

An idle koda runner should not hold the agent SDK in memory. nax-agent 0.94.3 ships light entry points
(`./credentials`, `./runtime`, `./redact`) so an embedder can install its startup slots without loading the
session, tool, sandbox or provider code. This design makes the runner daemon load the full SDK only when a thread
job opens a session. Until then it stays on the light entries.

## Why the obvious change saves nothing (measured 2026-11-29)

Bun 1.4.5, macOS arm64, nax-agent and nax-agent-acp 0.94.3, RSS added by `await import(...)` after a forced GC:

| Import | Source mode | Compiled binary |
|:---|---:|---:|
| `./credentials` + `./runtime` + `./redact` | 4.5 MiB | (in the 10.5 MiB total) |
| `@nathapp/nax-agent` | 27 MiB | |
| `@nathapp/nax-agent-acp/client` (imports the root) | 42 MiB | |
| root + acp/client | 43 MiB | +13 MiB (10.5 -> 23.5 total) |

The runner on this Mac (koda-test, and the planned prod LaunchDaemon) runs from source (`bun src/main.ts`),
so the source column is the one that applies: about 38 MiB of a ~53 MiB idle footprint.

Switching the three startup imports to the light entries and lazy-loading `session-factory` is not enough by itself:

- `commands/run.ts` always wires `probeAcpAgents` into the daemon (`createAcpOfferMemory(... probeAcpAgents())`).
- The capability probe runs at daemon start and then every `capabilityProbeMs` (600 s) and on SIGHUP.
- `probeAgent` calls `launchCandidateKind` from `@nathapp/nax-agent-acp/client` first, then `createAgentSession`.

So on every production runner the full SDK is in memory within the first probe, seconds after start. The probe
is the thing to move.

## Design

### 1. The probe runs in a child process

- New internal command `acp-probe` in `dispatchInternal` (`src/internal-commands.ts`), handled before commander
  like `git-cred`, `shim` and `provider-cred`. It runs the existing `probeAcpAgents()` unchanged, writes the
  `ThreadAcpOffer[]` as one JSON line on stdout, then finishes its own cleanup (late session closes, workdir
  removal) and exits 0.
- New `probeAcpAgentsOutOfProcess(deps)` in `src/capabilities/` becomes the production `AcpAgentProbe` in
  `commands/run.ts`. It spawns `[...selfCommand(), 'acp-probe']` (D84 argv, so it works in source and compiled
  form). It passes the daemon's environment through, because the probe already uses `inheritEnv: true` and the
  agents' auth homes come from it. stdin is ignored, stdout is capped (64 KiB), and stderr is drained and dropped.
- The parent reads the first stdout line and does not wait for the child to exit. The child has its own deadlines:
  20 s per agent, agents in parallel, and late sessions closed when they settle. The parent keeps a hard cap
  (120 s) and sends SIGKILL only past it. Killing the child at its own probe deadline would skip the late-close
  handlers and orphan the ACP agent processes, which the ACP client launches detached in their own groups (#518).
- Output is validated before it is returned: an array of at most `ACP_AGENTS.length` offers, each agent in
  `ACP_AGENTS`, booleans and arrays typed, and models and efforts filtered by `ACP_MODEL_ID_RE` / `ACP_EFFORT_RE`
  as today. The API validates again; the runner does not forward a malformed report.
- **Failure keeps today's semantics.** The offer memory (`acp-offer-memory.ts`) keeps the last good offer only
  for an offer that carries `lastError`. A rejected probe would bypass it and drop every agent for an interval.
  So a spawn failure, bad JSON, a missing line or the hard cap resolves to one offer per agent:
  `{ launchable: true, loggedIn: null, models: [], efforts: [], checkedAt, lastError: { code } }`, with code
  `timeout` for the cap and `error` otherwise. `launchable: true` follows the existing rule that a launch check
  that cannot answer counts as launchable.

### 2. The daemon's startup graph stays on the light entries

| File | Today | After |
|:---|:---|:---|
| `daemon/daemon.ts` | `configureCredentials` from root | from `@nathapp/nax-agent/credentials` |
| `daemon/owned-processes.ts` | runtime slot from root | from `@nathapp/nax-agent/runtime` |
| `thread/thread-event-writer.ts` | `redactSecrets` from root | from `@nathapp/nax-agent/redact` |
| `daemon/daemon.ts` | `new ThreadSessionFactory(...)` at start (static import) | lazy wrapper: `open()` does `await import('../thread/session-factory')` on first call; `pendingTranscripts()` returns `undefined` until loaded |
| `commands/run.ts` | static `probeAcpAgents` (pulls acp/client) | static `probeAcpAgentsOutOfProcess` (no SDK import); the in-process probe module is loaded only by the `acp-probe` child |
| `thread/session-factory.ts` `agentSessionCode` | `instanceof AgentSessionError`, then structural | used by the out-of-process module too, so moved to a leaf file with the structural check only (the `code` string is the contract, as its comment already says) |

Type-only imports from the root stay; they are erased.

- The lazy wrapper keeps `open()`'s contract: it never rejects, so an import failure resolves to
  `{ ok: false, reason: 'session_error' }`.
- The first thread job pays the import, about 0.2-0.5 s, once per daemon lifetime. After that the SDK stays loaded
  until restart, as it does today.
- Bump `@nathapp/nax-agent` and `@nathapp/nax-agent-acp` in `apps/runner/package.json` from exact `0.92.15` to
  exact `0.94.3`, and regenerate `bun.lock`. Fix only what the new types force. This is the first bump past 0.92,
  so it carries the 0.93 and 0.94 changes into thread sessions; the existing runner unit, integration and ACP
  real-process tests are the gate.

### 3. Guard test

A spec spawns `bun -e` that imports `src/commands/run.ts` and `src/daemon/daemon.ts` (the startup graph) and prints
`Object.keys(require.cache)`. Bun lists ESM modules there; this was checked on 1.4.5. The spec fails on any path
under `@nathapp/nax-agent-acp/` or under `@nathapp/nax-agent/dist/` other than the light entries and their pinned
leaves (`light/`, `infra/credentials-config`, `infra/nax-error`, `runtime/`, `internal/redact`). It checks the
module graph, not an RSS bound, so it does not flake.

## Cost and trade-offs

- One extra short-lived Bun process per probe (every 600 s, plus start and SIGHUP): about 40 MiB for up to ~20 s.
  The ACP agent processes it starts are the same ones the in-process probe starts today, and they dominate.
- The saving lasts only until the first thread job after a restart. On a runner that serves threads all day it
  is smaller in practice. Fleet nax jobs (plan/run/review) already run as separate `nax` processes and are
  unaffected.
- In a compiled binary the saving is about 13 MiB, not 38. Bun's bundle is much cheaper to hold than source
  modules.

## Out of scope

- Recording the probe's ACP agent pids in the `OwnedProcessLedger`. The in-process probe passes no `onProcess`
  today either. This is a separate, existing gap; see open question 2.
- Running thread sessions out of process.
- Any nax-agent change.

## Open questions for the owner

1. Is about 38 MiB at idle (source mode, until the first thread job) worth one extra Bun process per probe
   interval and a two-minor SDK bump? If prod will run the compiled binary, the saving is about 13 MiB.
2. Should the child forward `spawned`/`exited` pids so the daemon records the probe's agents in its ledger? This
   fixes the existing gap above, but it adds a pipe protocol. Recommendation: not in this change.
3. Ship it as a nax workflow feature (spec, `nax plan`, `nax run`), or as a direct PR? It is about 3 stories:
   bump + light imports, out-of-process probe, lazy session factory + guard test.

# Masked Variables Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An agent's sandboxed commands can use a `standard` secret in HTTPS requests to listed hosts without seeing it.

**Architecture:** The API tells the runner the names and hosts with the job's variables. The runner checks the repository's resolved nax config, adds the masks to the job's nax profile, or withholds them with a notice. nax fetches each value through the helper and socket that already serve model keys; the runner forwards every request to the API and keeps no value.

**Tech Stack:** TypeScript; NestJS, Prisma and Vitest (`apps/api`); Bun and `bun:test` (`apps/runner`); Nuxt and Jest (`apps/web`); Commander and Jest (`apps/cli`); nax 0.96.22 or newer (`execution.sandbox.credentials.maskedEnv`; checked with 0.96.25). One additive migration.

**Spec:** `docs/superpowers/specs/2026-12-26-masked-variables-design.md`

**Branch:** `feat/secret-store-masked-variables`, rebased on main at `004c9ee80`, where every credential socket has its token file (`apps/runner/src/credentials/socket-token.ts`)

## Global Constraints

- Masked delivery: level `STANDARD`, delivery `MASKED_VARIABLE`, 1 to 10 `maskHosts`, value matching `/^[\x20-\x7E]{1,8192}$/`, name passing `jobVariableNameProblem`.
- Only RUN, AGENT and the fix step of FIX. Never a thread, PLAN, REVIEW, the review step of FIX or a config job.
- The nearest scope wins for a name across both deliveries. A masked row hides a wider `low` row even when it is withheld.
- A masked value is in one sync response, one socket reply and nax's memory. It is never in a grant of job variables, a nax profile, an environment variable koda sets, a process argument, a log, an audit or activity entry, an error, a DTO or a file, and the runner keeps no copy.
- Withheld reasons, exactly: `nax_version`, `no_helper`, `external_agent`, `open_network`, `repository_masks`, checked in this order. Notice text, exactly: `masked variables withheld: <reason> (<NAME>, <NAME>)`.
- A masked value that cannot be read at the start fails it with `masked variables: secret store unavailable`, `masked variables: value not usable` or `masked variables: timeout`.
- A job never starts with a profile that nax has not resolved since its last write: the private read denies of the profile are the runner's protection.
- The store is never called while a job lock or a transaction is held.
- Every protocol addition is optional: an older runner or API keeps working.
- This repository is public: no local paths, hostnames, private project names or real people's names. No test value may look like a real token.
- API strings in `apps/api/src/i18n/{en,zh}`, web strings in `apps/web/i18n/locales/{en,zh}.json`. No emojis, no `console.log`.
- Commands: API `cd apps/api && bun run test:scoped <file>`; runner `cd apps/runner && bun test --timeout 30000 <file>`; web and CLI `bunx jest <file>` in the app. Never bare `bun test`.

## Review Focus

1. A repository secret is masked and a global `low` one has the same name: the job never gets the global value (Task 2).
2. The repository's allow-list does not name the secret's host: nax would refuse the whole config, so the job must get both lists (Task 5).
3. The daemon restarts while a job runs: nax's next request is still answered (Task 4).
4. The secret is disabled, or its hosts change, between the start and a later request: a disabled one is refused; a change of hosts applies to the next job (Task 3).
5. A person turns masking on for a stored value that has a line break: refused at once, not at the next job (Task 1).
6. Adding the masks drops or changes a private read deny of the job's profile: the job must not start (Task 5).

---

### Task 1: A secret can be masked for listed hosts

**Files:**
- Create: `apps/api/src/fleet/secrets/masked-variable.ts`, `apps/api/prisma/migrations/20270217090000_secret_mask_hosts/migration.sql`
- Modify: `apps/api/prisma/schema.prisma` (`Secret`), `secret.domain.ts` (`AVAILABLE_DELIVERIES`, `Secret`, `NewSecret`, `SecretPatch`), `prisma-secret.repository.ts`, `secrets.service.ts`, `dto/secret.dto.ts` (all in `apps/api/src/fleet/secrets/`), `apps/api/src/i18n/{en,zh}`
- Test: `masked-variable.spec.ts`, `secret.domain.spec.ts`, `secrets.service.spec.ts`, `apps/api/test/integration/fleet-secrets.integration.spec.ts`

**Interfaces:**
- Produces:

```ts
// masked-variable.ts
export const MASK_HOSTS_MAX = 10;
/** The hosts lower-cased, in the order given; null when one is not allowed, repeated, or the count is wrong. */
export function parseMaskHosts(hosts: unknown): string[] | null;
/** Whether nax's helper can carry the value and a header can hold it. */
export function isMaskableValue(value: string): boolean;
// Secret, NewSecret, SecretPatch (optional there), SecretDto, create and update bodies (optional)
maskHosts: string[];
```

- [ ] **Step 1: Write the failing rule tests**

```ts
it.each([
  [['api.example.com'], ['api.example.com']], [['API.Example.com', 'eu.example.com'], ['api.example.com', 'eu.example.com']],
  [[], null], ['api.example.com', null], [['localhost'], null], [['10.0.0.1'], null], [['*.example.com'], null],
  [['https://api.example.com'], null], [['api.example.com:443'], null], [['api.example.com/v1'], null], [['-a.example.com'], null],
  [['api.example.com', 'API.example.com'], null], [Array.from({ length: 11 }, (_, i) => `h${i}.example.com`), null],
])('parseMaskHosts(%j) is %j', (hosts, expected) => expect(parseMaskHosts(hosts)).toEqual(expected));
it.each([['dummy value', true], ['', false], ['a\nb', false], ['a\u0000', false], ['caf\u00e9', false], ['a'.repeat(8192), true], ['a'.repeat(8193), false]])(
  'isMaskableValue(%j) is %s', (value, expected) => expect(isMaskableValue(value)).toBe(expected));
```

- [ ] **Step 2: Run them.** Expected: FAIL, module not found. Implement both. Run. Expected: PASS.
- [ ] **Step 3: Write the failing service tests**, with the harness of `secrets.service.spec.ts`:

| Test name | Expectation |
|---|---|
| `creates a masked secret with its hosts` | the row holds `deliveries: ['MASKED_VARIABLE']`, `maskHosts: ['api.example.com']`; the DTO shows both |
| `refuses masking without hosts` | validation error on `maskHosts`; nothing written to the store |
| `refuses hosts on a secret that is not masked` | validation error on `maskHosts` |
| `refuses a masked value with a line break, on create and on rotate` | validation error on `value`; nothing written |
| `refuses a reserved name for a masked secret` | `GITHUB_TOKEN` gives a validation error on `deliveries` |
| `turning masking on reads the stored value once and refuses one that does not fit` | `store.get` called once; validation error on `deliveries`; row unchanged; the error holds no value |
| `turning masking off clears the hosts` | the patch has `maskHosts: []` |
| `records changed hosts` | activity `secret.updated` has `maskHosts`; no value |

- [ ] **Step 4: Run them.** Expected: FAIL. **Implement.** The column is `"maskHosts" JSONB NOT NULL DEFAULT '[]'`. The stored value is read before the transaction, and the row's version is compared under its lock, as `rotate` does. Run. Expected: PASS.
- [ ] **Step 5: Extend the integration spec:** create, change the hosts and read a masked secret over HTTP; each write without a proof of identity answers the usual refusal; the value is in no response. Regenerate the CLI client with the repository's script. Run. Expected: PASS with no skip.
- [ ] **Step 6: Commit** `feat(api): let a standard secret be masked for listed hosts`

---

### Task 2: The runner learns a job's masked names

**Files:**
- Modify: `packages/fleet-protocol/src/index.ts`, `apps/api/src/fleet/secrets/prisma-secret.repository.ts` (`DELIVERABLE`), `job-variable.reader.ts`, `apps/api/src/fleet/sync/job-variable.granter.ts`, `sync-request.parser.ts`
- Test: `job-variable.reader.spec.ts`, `job-variable.granter.spec.ts`, `sync-request.parser.spec.ts`, `apps/api/test/integration/job-variable-sync.integration.spec.ts`

**Interfaces:**
- Consumes: `Secret.maskHosts` (Task 1).
- Produces:

```ts
// fleet-protocol
export interface JobVariableRequest { jobId: string; leaseEpoch: number; masked?: true }
export interface MaskedVariable { name: string; hosts: string[] }           // never a value
export interface JobVariableGrant { jobId: string; variables: JobVariable[]; masked?: MaskedVariable[] }
// JobVariableReader
type JobVariableResolution = { ok: true; variables: ResolvedJobVariable[]; masked: MaskedVariable[] } | { ok: false; reason: ... };
/** The masked row that applies to `name` in this scope, or null: the nearest row of either delivery decides. */
maskedRow(scope: JobVariableScope, name: string): Promise<Secret | null>;
```

- [ ] **Step 1: Write the failing reader tests**

| Rows | Expectation |
|---|---|
| repo masked `KEY`, global low `KEY` | `variables: []`, `masked: [{ name: 'KEY', hosts }]`; the global value is not read |
| repo low `KEY`, global masked `KEY` | the repo value; `masked: []` |
| masked, disabled | in neither list |
| masked only | `store.get` never called |
| 65 names over both deliveries | `limit_exceeded` |
| `hasAny` for a scope with only masked rows | not in the set |

- [ ] **Step 2: Run, implement, run.** Expected: FAIL, then PASS with the existing cases.
- [ ] **Step 3: Write the failing granter tests.** With `masked: true` the grant carries `masked`; without it the key is absent; a THREAD job never has it; `issues.record` is not called for a masked name. The parser keeps `masked: true` and refuses any other value.
- [ ] **Step 4: Run, implement, run.** Expected: FAIL, then PASS.
- [ ] **Step 5: Extend the integration spec:** a RUN job with a masked repository secret over a global `low` one of the same name gets the name and hosts; neither value is in the response. Expected: PASS with no skip.
- [ ] **Step 6: Commit** `feat(api): tell a runner which masked variables a job has`

---

### Task 3: The API hands out one masked value on request

**Files:**
- Create: `apps/api/src/fleet/sync/masked-value.granter.ts`
- Modify: `packages/fleet-protocol/src/index.ts`, `apps/api/src/fleet/sync/{sync-request.parser,sync.service,sync.module}.ts`
- Test: `masked-value.granter.spec.ts`, `sync-request.parser.spec.ts`, `apps/api/test/integration/masked-value-sync.integration.spec.ts`

**Interfaces:**
- Consumes: `JobVariableReader.maskedRow`, `isMaskableValue`.
- Produces:

```ts
// fleet-protocol; SyncRequest.maskedValueRequests? (at most 64), SyncResponse.maskedValues? and maskedValueErrors?
export interface MaskedValueRequest { jobId: string; leaseEpoch: number; name: string }
export interface MaskedValue { jobId: string; name: string; value: string }   // secret: in memory only
export type MaskedValueErrorReason = 'job_not_active' | 'not_eligible' | 'store_unavailable' | 'not_usable';
export interface MaskedValueError { jobId: string; name: string; reason: MaskedValueErrorReason }
```

- [ ] **Step 1: Write the failing granter tests**, with the mocks of `job-variable.granter.spec.ts`:

| Test name | Expectation |
|---|---|
| `hands out the value of the row that applies` | one `maskedValues` entry; `issues.record` once with job, secret and version |
| `records a second request of a version once` | activity `secret.issued` once, payload `{ name, level: 'STANDARD', scope, version }` |
| `refuses a name that is low, unknown, disabled or hidden by a nearer row` | `not_eligible`; no store read |
| `refuses a thread, a review job and a cancelled job` | `not_eligible`, `not_eligible`, `job_not_active` |
| `gives nothing to a stale lease` | no entry; `fence.abandon` called |
| `gives nothing when the secret was disabled while its value was read` | `not_eligible`; nothing recorded |
| `answers a store failure without its text` | `store_unavailable`; the log has the secret id, no value |
| `refuses a stored value that does not fit` | `not_usable` |

- [ ] **Step 2: Run, implement, run.** Same three phases as `JobVariableGranter`: check under the lock, read with no lock, check again and record. A second look that finds another row version answers `store_unavailable`, so the runner asks again. Expected: FAIL, then PASS.
- [ ] **Step 3: Wire it** into the sync beside the job variables, inside the same time budget. The parser takes `name` by the secret name pattern, at most 128 characters.
- [ ] **Step 4: Write the integration spec:** two runners and two jobs; each gets only its own job's value; after hand-out a dump of the activity, issue, audit and command tables does not hold the sentinel. Expected: PASS with no skip.
- [ ] **Step 5: Commit** `feat(api): hand a masked value to the runner that holds the job`

---

### Task 4: nax's helper can ask for a named secret

**Files:**
- Create: `apps/runner/src/credentials/masked-value-cache.ts`
- Modify: `apps/runner/src/credentials/{cred-server,broker,provider-cred}.ts`, `apps/runner/src/sync/sync-loop.ts`, `apps/runner/src/daemon/daemon.ts`
- Test: `masked-value-cache.spec.ts`, `cred-server.request-line.spec.ts`, `provider-cred.spec.ts`, `apps/runner/test/unit/masked-value-socket.spec.ts`

**Interfaces:**
- Consumes: the messages of Task 3; the socket's token file and its request form `<token> <request>\n`.
- Produces:

```ts
// masked-value-cache.ts: requests only, as JobVariableCache; never a value
export type MaskedValueAnswer = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: MaskedValueErrorReason | 'timeout' | 'cancelled' | 'unavailable' };
// CredentialBroker
maskedValue(job: JobRow, name: string, isCancelled?: () => boolean): Promise<MaskedValueAnswer>;
// socket request line, beside `<token> provider <id>\n`
//   <token> secret <NAME>\n   ->   {"ok":true,"value":"..."} | {"ok":false,"reason":"none"|"error"|"bad request"}
```

- [ ] **Step 1: Write the failing tests**

| File | Test | Expectation |
|---|---|---|
| request line | `<token> secret NAME` | the reply of the job's lookup |
| | wrong or missing token; bad name | `bad request`; no lookup |
| | a 128-character name with its token | accepted (`MAX_REQUEST_BYTES` becomes 256) |
| | `<token> provider zai` | as before |
| provider-cred | `{"version":1,"secret":"API_KEY"}` with socket and token | stdout `{"version":1,"kind":"api-key","key":"..."}`, exit 0, no `expiresAt` |
| | no socket | a decline, exit 0 |
| | `none` | a decline, exit 0 |
| | any other failure | exit 1, a fixed line with neither name nor value |
| | both `secret` and `providerId` | exit 1 |
| socket spec | broker, socket and a scripted sync client: a second request | a second sync request: nothing is remembered |
| | a new broker for the same job and epoch | nax's next request is answered |
| | release during a wait | `error`; no request left |

- [ ] **Step 2: Run them.** Expected: FAIL. **Implement**, `not_eligible` and `job_not_active` mapping to `none`, everything else to `error`. Run. Expected: PASS.
- [ ] **Step 3: Run** `bun run test`, `bun run type-check`, `bun run lint`. Expected: PASS.
- [ ] **Step 4: Commit** `feat(runner): answer nax's request for a named secret`

---

### Task 5: A job starts with its masks, or says why not

**Files:**
- Create: `apps/runner/src/executor/masked-variables.ts`
- Modify: `apps/runner/src/credentials/job-variable-cache.ts` (`masked` in request and answer), `apps/runner/src/executor/{host-executor,job-profile}.ts`, `apps/runner/src/executor/job-executor.ts` (`SpawnOptions.onNotice`), `apps/runner/src/supervisor/job-run.ts`, `apps/runner/src/capabilities/{nax-json,job-rules-check}.ts`
- Test: `masked-variables.spec.ts`, `job-variable-cache.spec.ts`, `job-profile.spec.ts`, `apps/runner/test/unit/host-executor-job-variables.spec.ts`, `nax-json.spec.ts`, `job-rules-check.spec.ts`

**Interfaces:**
- Consumes: `CredentialBroker.maskedValue` (Task 4), `MaskedVariable` (Task 2).
- Produces:

```ts
// nax-json.ts, from `nax config --json`; null when the output cannot be read
export interface SandboxFacts { transport: string; allowedDomains?: readonly string[]; hasOwnMasks: boolean }
export function parseSandboxFacts(value: unknown): SandboxFacts | null;
// masked-variables.ts
export type WithheldReason = 'nax_version' | 'no_helper' | 'external_agent' | 'open_network' | 'repository_masks';
export function withheldReason(caps: { naxVersion: string; providerVault: boolean }, facts: SandboxFacts): WithheldReason | null;
export interface MaskOverlay { allowedDomains: string[]; maskedEnv: Array<{ name: string; injectHosts: string[] }> }
export function maskOverlay(masked: readonly MaskedVariable[], allowedDomains: readonly string[]): MaskOverlay;
// job-profile.ts: adds `execution.sandbox.{network.allowedDomains,credentials.maskedEnv}` to the written profile, 0600
export function addMasksToJobProfile(naxHome: string, jobId: string, overlay: MaskOverlay): Promise<void>;
// job-rules-check.ts: RequiredRules gains `masks?: { readonly hosts: readonly string[] }`: a `credentials` block is there and every host is allowed
```

- [ ] **Step 1: Write the failing rule tests**

```ts
const caps = { naxVersion: '0.96.22', providerVault: true };
const facts = { transport: 'native', allowedDomains: ['registry.npmjs.org'], hasOwnMasks: false };
test.each([
  [caps, facts, null],
  [{ ...caps, naxVersion: '0.96.21' }, facts, 'nax_version'],
  [{ ...caps, providerVault: false }, facts, 'no_helper'],
  [caps, { ...facts, transport: 'acp' }, 'external_agent'],
  [caps, { ...facts, allowedDomains: undefined }, 'open_network'],
  [caps, { ...facts, allowedDomains: [] }, null],
  [caps, { ...facts, hasOwnMasks: true }, 'repository_masks'],
] as const)('%j with %j is %s', (c, f, reason) => expect(withheldReason(c, f)).toBe(reason));
test('the overlay keeps the repository hosts and adds each new one once', () => {
  const masked = [{ name: 'A_KEY', hosts: ['api.example.com'] }, { name: 'B_KEY', hosts: ['api.example.com', 'registry.npmjs.org'] }];
  expect(maskOverlay(masked, ['registry.npmjs.org'])).toEqual({
    allowedDomains: ['registry.npmjs.org', 'api.example.com'],
    maskedEnv: [{ name: 'A_KEY', injectHosts: ['api.example.com'] }, { name: 'B_KEY', injectHosts: ['api.example.com', 'registry.npmjs.org'] }],
  });
});
```

`parseSandboxFacts` reads `requirements.transport` and `config.execution.sandbox`; nax prints an existing `credentials` block as `"***"`, which is `hasOwnMasks: true`. A host printed as `"***"` makes the answer null: the list could not be written back.

- [ ] **Step 2: Run, implement, run.** Expected: FAIL, then PASS.
- [ ] **Step 3: Write the failing executor tests**, for RUN, AGENT and the fix step:

| Test name | Expectation |
|---|---|
| `starts with masks in the profile and no value anywhere` | the profile has the overlay; the sentinel is in neither profile, environment, arguments nor log |
| `keeps every other key of the profile` | relay, bot limit, `quality` and `sandbox.enabled` unchanged |
| `reads each value once before the start` | `maskedValue` once per name, then nax starts |
| `does not start when a value cannot be read` | throws `masked variables: secret store unavailable`; nax not started; profile without masks |
| `starts without masks and gives notice` | `onNotice('masked variables withheld: open_network (A_KEY, B_KEY)')`; `maskedValue` not called |
| `does not read the config when there is nothing masked` | no nax call |
| `does not start when the private read rules are gone after the masks were added` | throws `sandbox rules not applied`; nax not started |
| `asks nax again only when masks were added` | without masks, no extra config call |
| `a second attempt of a job` | its own earlier masks are not taken for the repository's |
| `a config that cannot be read` | throws `masked variables: nax config not readable` |
| `the review step of a FIX asks for nothing` | no request |
| `a cancel during the reads` | ends as a cancel during job variables does |

- [ ] **Step 4: Run them.** Expected: FAIL. **Implement:** order in `spawn` is job variables, facts, decision, values, masks in the profile, rules check, `assertRepoProfiles`, nax. `spawnFixStep` writes a new profile, so its facts come after that write, and one rules check at the end covers both. A failed check removes the masks again. `job-run.ts` turns `onNotice` into a `lifecycle` event of level `warn`. The config call uses the job's own profile chain and the job check's time limit. Run. Expected: PASS.
- [ ] **Step 5: Check the real nax**, in a spec that is skipped when nax is not installed: the written profile, resolved by `nax config --profile` in a repository with its own allow-list, is accepted and holds both hosts, the private read denies and the masks; and in a package with its own `execution.sandbox` it resolves the same.
- [ ] **Step 6: Run** the runner's suite, type-check and lint. **Commit** `feat(runner): start a job with its masked variables`

---

### Task 6: The form, the table and the job page

**Files:**
- Modify: `apps/web/lib/secrets.ts` (`OfferedDelivery`, `offeredDeliveries`, `DELIVERY_KEYS`), `apps/web/components/secrets/{SecretFormDialog,SecretTable,SecretRowMenu}.vue`, `apps/web/components/SettingsSecretsCard.vue`, `apps/web/lib/fleet-job-reasons.ts`, `apps/web/components/fleet/FleetJobTimeline.vue`, `apps/web/i18n/locales/{en,zh}.json`, `apps/cli/src/commands/secret.ts`
- Create: `apps/web/components/secrets/SecretHostsField.vue`
- Test: `apps/web/tests/lib/secrets.spec.ts`, `tests/lib/fleet-job-reasons.spec.ts`, `tests/components/secret-form-dialog.spec.ts`, `tests/components/fleet-job-timeline-steps.spec.ts`, a new `tests/components/secret-row-menu.spec.ts`, `apps/cli/src/commands/secret.spec.ts`

**Interfaces:**
- Consumes: `maskHosts` (Task 1), the notice and failure texts (Task 5).
- Produces: `jobReasonKey` answers `fleet.jobs.reasons.masked.<reason>` for a withheld notice and `fleet.jobs.reasons.variables.*` for the three failures, with and without the `spawn failed: ` prefixes.

Fixed copy (zh says the same):

| Key | English |
|---|---|
| `secrets.masked.check` | Let agents use it without seeing it |
| `secrets.masked.hint` | Commands of run, agent and fix jobs get a stand-in value. The real one is added only to HTTPS requests to the hosts below. It needs a repository whose nax sandbox limits the network. Threads and external agents do not get it. |
| `secrets.masked.limit` | An agent can still use the key at these hosts. Tests and other code that a job runs outside the sandbox are not kept from finding it. Use a key with few rights. |
| `secrets.masked.hosts` | Hosts, one per line, such as api.example.com |
| `secrets.masked.hostsHint` | Only hosts that never send the key back in an answer. |
| `reasons.masked.open_network` | Masked variables were left out: this repository's nax sandbox does not limit the network. |
| `reasons.masked.no_helper` | Masked variables were left out: the runner's secret helper is not switched on. |
| `reasons.masked.nax_version` | Masked variables were left out: the runner needs nax 0.96.22 or newer. |
| `reasons.masked.external_agent` | Masked variables were left out: this job uses an external agent. |
| `reasons.masked.repository_masks` | Masked variables were left out: the repository's nax config sets its own. |

- [ ] **Step 1: Write the failing tests:** a `standard` secret offers masking and CI, a `low` one only the job variable; the form requires a host when masking is on, sends `maskHosts` as a list and shows the limit text; the row menu can edit the hosts and turn masking off, each with proof; the table shows "Masked" and its hosts; a job line with each notice shows the words and the names; the CLI prints `masked (api.example.com)`.
- [ ] **Step 2: Run, implement, run.** Expected: FAIL, then PASS with the locale parity specs.
- [ ] **Step 3: Commit** `feat(web): offer masked variables and say when they are left out`

---

### Task 7: Guide and release note

**Files:**
- Modify: `docs/guides/secret-store-openbao.md`, `docs/deployment/runner.md`, `docs/architecture.md`
- Create: `.changeset/masked-variables.md`
- Test: `cd apps/api && bun run test:tooling`

**Interfaces:** none.

- [ ] **Step 1: The guide:** what a masked variable is; an example repository allow-list; the five reasons and what to do about each; every limit of section 5 of the spec, in its words; that threads do not get them; that a masked secret hides a `low` one of a wider scope.
- [ ] **Step 2: The runner page:** nax 0.96.22, `koda-runner vault enable`, which a nax home holds for one runner only and which an `auth` block in nax's `config.local.json` overrides; API first, then runners; an older runner leaves the variables out without a notice.
- [ ] **Step 3: `docs/architecture.md`:** the third path out of the store, in three sentences.
- [ ] **Step 4: The changeset:** minor for the API, runner, web and CLI packages; it adds a migration.
- [ ] **Step 5: Run** the tooling suite. Expected: PASS. **Commit** `docs: describe masked variables`

---

## After the last task

- [ ] Full suites: API unit, integration and tooling; runner; web; CLI; type-check and lint in each.
- [ ] A real AGENT job on a throwaway stack with a dummy secret, in a repository with an allow-list: the command prints a stand-in; a listed test host receives the real value and another allowed host the stand-in; the value is in no log, file or database row. It uses a model and a public echo host, so ask the owner first.
- [ ] The same job in a repository without an allow-list: the notice is on the job page.

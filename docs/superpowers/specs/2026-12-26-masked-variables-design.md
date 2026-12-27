# Masked variables: design

Status: approved by the owner on 2026-12-26, with the decisions in section 3. Built. Checked against koda `004c9ee80` and nax 0.96.25 on 2026-12-27; what that changed is in section 6, and what building it changed in section 7.

## 1. Intent

An agent can only use a secret today if it can read it (`low`, a job variable). A masked variable lets a command call an API with a key the agent does not see: the command gets a dummy value, and nax's sandbox puts the real one into HTTPS requests to the hosts listed for that secret.

**Goal:** a `standard` secret with the masked delivery and a list of hosts works in the agent's sandboxed commands of RUN, FIX and AGENT jobs.

**Non-goals**

- Threads. nax keeps one sandbox runtime per process, set up by its first session, and the runner hosts all threads in one process. Tried with nax-agent 0.96.22: the second session's command got no masked variable. This needs a nax change first.
- External (ACP) agents, quality gates, tests and other declared commands. They run outside nax's sandbox and get nothing.
- Keys sent in a URL or over plain HTTP, certificates, and anything that is not an HTTPS header or body.
- Restricting a repository's network on its behalf.

**Anti-goal:** a person must never believe that a value is hidden where it is not. Every case in which koda withholds a variable, and every limit in section 5, is said where the person makes the choice or reads the result.

## 2. What the person sees

- The form of a `standard` secret offers "Let agents use it without seeing it", with a list of hosts and the limits.
- On the job page, one line when variables were withheld: which names, and why.
- A job whose masked value cannot be read does not start and says so, as with a job variable.

## 3. Decisions

| Question | Decision |
|---|---|
| Which jobs? | RUN, AGENT and the fix step of FIX, with a native agent: the jobs that take job variables. |
| The repository's network is open? | Withheld, with a notice. nax masks only when `execution.sandbox.network.allowedDomains` is set. |
| Network restricted? | koda adds the secret's hosts to the allow-list for that job only. |
| The runner cannot mask? | The job runs without the variable and says why. It does not wait: a global secret would otherwise hold every job of a fleet without the helper. |
| Same name at two scopes? | The nearest scope wins, whatever the delivery. A withheld masked variable is not replaced by a `low` one of a wider scope. |
| The store is down? | The job does not start, as for a job variable. |
| Code that nax runs on the host? | Accepted as a limit, and stated (section 5). |

## 4. How it works

**Metadata.** `Secret.maskHosts` holds 1 to 10 host names. A host is lower case, has at least two labels, and is no address, wildcard, scheme or port. The value must fit a header and nax's helper: 1 to 8192 printable ASCII characters. Changing the hosts needs the same proof of identity as every secret change. The nearest row of a name decides it for threads too: a masked one hides a
wider `low` one from an Ask or Full thread, which gets neither.

**Start of a job.**

1. The runner asks for the job's variables as today, with `masked: true`. The API answers the job variables with their values, and the masked ones as name and hosts, without a value.
2. When there are masked ones, the runner reads the resolved nax config in the clone and decides: deliver all, or withhold all for one reason.
3. To deliver, it asks for each value once, so a store that is down fails the start, and drops the answers. Then it adds the masks, and the allow-list with their hosts, to the job's nax profile. The profile holds no value. The runner then resolves the config once more: the job starts only when the private read rules, the sandbox, the masks and every host are in it. A job that is to get masks and whose socket cannot be opened does not start: `masked variables: secret store unavailable`.

Before any job starts, with or without masked variables, the runner also refuses it with `sandbox rules not applied` when the repository's `execution.sandbox.filesystem.allowWrite` reaches the runner's private files, the nax home or other jobs' folders, or leaves the repository by a relative path. The runner log names the setting. For the same reason a runner home or nax home must not be under a folder that nax always lets commands write to: the repository, the temporary folder or a package cache.

| Withheld because | Found by |
|---|---|
| `nax_version` | nax older than 0.96.22 |
| `no_helper` | the runner does not report `providerVault` (`koda-runner vault enable`) |
| `external_agent` | the resolved transport is not native |
| `open_network` | no `allowedDomains` in the resolved config |
| `repository_masks` | the repository's nax config has its own `credentials` block. nax hides its content, and koda's list would replace it |

A missing sandbox is no reason of its own: koda forces nax's sandbox on for these jobs and refuses one on a runner without it.

**While it runs.** nax asks its helper for a value by name. The helper asks the job's socket, and the runner asks the API through the sync, every time. nax keeps the value for the life of its process; the runner keeps it nowhere. The API checks the lease, the job and the secret again under the job lock and records `secret.issued` once per version.

**The socket** is the one that serves model keys, with the same token beside it. A named secret is one more kind of request on it. The socket hands one out only when the job's own profile, written by the runner, lists the name, and it checks this on every request. So a repository that sets masks of its own gets no value from koda, and neither does a job whose masks were withheld.

**Versions.** An older API ignores `masked` and answers no masked names. An older runner never asks: its jobs run without the variable and without a notice, which the guide says.

## 5. Limits, to state in the form and the guide

- The agent does not see the value in its commands. Code that nax runs on the host, such as tests and quality gates, runs as the runner's own user, and an agent can write that code. koda cannot keep a value from host code that sets out to find it. Give a masked secret only the rights that a job may use.
- That limit covers every job on the same runner, other projects' included, and an external agent that a job with a native default agent starts for a stage or as a fallback. To avoid both: a runner of its own for such secrets, and no external agent in the configs of those jobs.
- An agent can still use the key: any command may send any request to a listed host.
- A host that returns the key in a response shows it to the agent. List only API hosts that never do.
- The helper is one setting of a nax home. Of two runners that share a nax home, only the one that ran `koda-runner vault enable` last can mask.
- Rotating or disabling a secret reaches a running job only when nax asks again. Replace a leaked key where it was issued.

## 6. Changed on 2026-12-27

- The job's config is resolved again after the masks are added, by the check that already guards the private read rules.
- The limit about a package's own `execution.sandbox` is gone: nax takes that setting from the root only, so the job's masks hold in every package.
- A limit was added for runners that share a nax home.

## 7. Changed while building

- The socket answers for the names in the job's profile only (section 4).
- The runner checks `allowWrite` before every job (section 4).
- The job's profile holds that list without the relative entries for folders of the clone, other than those under `.nax/`. The check judges the whole list.
- A job that cannot open its socket does not start when it is to get masks.
- A nax home holds one runner's helper, and an `auth` block in nax's `config.local.json` overrides what `koda-runner vault enable` writes to `config.json`.

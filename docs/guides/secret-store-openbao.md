# Secret store on OpenBao

koda keeps the values of its secrets in an external secret store. This guide sets up one [OpenBao](https://openbao.org/)
server on the same host as koda, ready for the `low` and `standard` levels.

Written for OpenBao **2.7.4**. Every path, address and token below is a placeholder; use your own.

Files that go with this guide, in [`docs/deployment/openbao/`](../deployment/openbao/):

| File | What it is |
|---|---|
| `openbao.hcl` | Server configuration |
| `koda-everyday-policy.hcl` | The policy of koda's token |
| `secret-stores.example.json` | koda's store configuration |

## What protects what

| Item | What it protects | Where it belongs |
|---|---|---|
| Seal key file | The everyday area: with it and a copy of the storage, anyone can read those values | On the server, mode 0600, service user only, plus one offline copy. **Never beside a snapshot** |
| Recovery keys | The right to make a new root token | Offline, split between people or places, apart from every backup |
| Production unseal keys | The production area, which stays sealed | Offline, apart from the seal key and every backup |
| Break-glass password | The other half of making a new root token | A password manager, apart from the recovery keys |
| koda's token | Reading and writing values in the everyday area | A file only root and the koda API's group can read |

Recovery keys cannot replace the seal key. If the seal key file is lost and there is no copy, the stored values are
gone, including those in every snapshot.

## What koda does and does not do

- A secret has a name and a value. The name is made of letters, digits and underscores and does not start with a
  digit. The value is kept as typed, including line breaks, so a key or certificate can be pasted whole.
- koda's database holds a secret's name, level, scope, delivery choices and the key the value is filed under. The
  secret's record never holds the value (a value that a thread prints is kept with its messages, see below), and
  **koda itself never displays a stored value** to any person, in any role. A value leaves the
  store only to be delivered to a job or a thread as a job variable, to be used by a job as a
  [masked variable](#masked-variables), or to be copied to a CI target that a person added
  (see [Copy a secret to CI](#copy-a-secret-to-ci)). A job or a thread can print a job variable: see below.
- Creating, rotating, changing and deleting a secret need a fresh proof of identity (passkey, two-factor or recovery
  code, or password) from a signed-in person. These requests are limited like sign-in, to five a minute; more answer 429.
- This version accepts values at the `low` and `standard` levels. The `high` level cannot be bound, so creating a
  `high` secret answers 503.
- In the web app, a project's secrets (and its repositories') are under the project's **Settings**, **Secrets** tab.
  Instance-wide secrets and the **Secret stores** panel are under **Admin**, **Secrets** (`/admin/fleet/secrets`).
- `koda secret list` lists the instance-wide secrets and `koda secret list --project <slug>` a project's.
  `koda secret sync` writes a secret's CI copies again. Create and change secrets in the web app, because those writes
  ask for a fresh proof of identity, which the CLI cannot give.
- koda's secrets screens never show a stored value: it is typed once and cannot be read back, only replaced
  (**Rotate**). A job's own logs, or a thread, can contain a value that was printed.
- The add form offers the **Low** and **Standard** levels. **Deliver to jobs as an environment variable** is offered
  for **Low** only; a **Standard** secret offers **Let agents use it without seeing it**
  (see [Masked variables](#masked-variables)) and **Copy to CI as a secret**.
- A `low` secret with the `JOB_VARIABLE` delivery reaches RUN and AGENT jobs, and the fix step of a FIX job. PLAN and
  REVIEW jobs, the review step of a FIX job, and config jobs receive none. Threads receive them as described below.
- A repository thread or a project thread in **Ask** or **Full** mode, with koda's own (native) agent, receives them
  too. They are set for the agent's shell (Bash) commands, including a name that a job's nax removes from its commands
  (see below); MCP servers and koda's own tools do not get them. **Read** threads, workspace threads, **Publish**,
  **Discard** and threads with an external agent (such as Claude Code or Codex) receive none.
- A repository thread gets what a job of its repository gets. A project thread gets the enabled secrets of its project
  and the global scope, the project's winning for one name. It gets no repository secret, because one session works on
  several repositories.
- A thread's values are asked for each time a session starts. A session stays open until it is idle, closed or changes
  mode, so a secret that is added, rotated or disabled takes effect at the next session.
- A value that a command prints is in the thread, for everyone who can read it, and goes to the model provider.
- koda keeps the thread, including tool calls and the start of each command's output, and the runner's disk keeps the
  session transcript. Only text shaped like a well-known key or token is masked, so do not count on it. Disabling or
  deleting the secret removes neither copy.
- A value that the agent writes into a file can leave with it: the thread's spec file is uploaded to koda as a draft
  version, and **Publish** in an Ask or Full thread commits every new or changed file that git does not ignore, and
  pushes that commit when it opens a pull request.
- In an **Ask** thread, a command that names the variable as `$NAME` is refused. A program or script that reads it
  works.
- After a leak, disabling the secret does not reach an open session. Switch the thread to Read or archive it, and
  replace the secret where it was issued. The switch is refused while a turn is running or a message is queued, so stop
  the turn first. A process that a command left running keeps the value until it ends.
- A job gets the enabled secrets of its repository, its project and the global scope. For one name, the repository's
  secret wins over the project's, and the project's over the global one. A job of a deleted project gets none.
- The nearest scope wins whatever the delivery. A masked secret hides a `low` one of the same name from a wider scope,
  also when the masked one is left out of a job. An Ask or Full thread then gets neither.
- A job gets every variable in its scope or none: at most 64 variables, masked ones included, and 256 KiB
  (262,144 bytes) of job-variable values. Beyond either limit the job fails at start with
  `spawn failed: job variables: too many or too large` (for the fix step of a FIX job, `fix spawn failed: ...`). The
  same limits apply to a thread: it does not start, and the message says so.
- Each variable is set in the environment of the nax process the runner starts. By default nax removes some names from
  the commands it runs (`quality.stripEnvVars`, which includes `NPM_TOKEN`, `ANTHROPIC_API_KEY` and
  `OPENAI_API_KEY`), so a secret with such a name is set but may not reach the agent's commands. This is nax
  configuration, which a repository can change.
- nax also starts an ACP agent (for example Claude Code or Codex) with an allow-list environment of its own. A job
  variable therefore reaches nax, the quality commands and a native agent's commands, but not an ACP agent's own shell
  unless nax is configured to pass it.
- What receives these values can read them, by design: that is what the `low` level means.
- A value that a job prints ends up in that job's logs and uploaded run files, which koda stores and shows to people who
  can read the job. koda does not scrub them.
- `JOB_VARIABLE` refuses names koda sets itself, and the well-known names that make a loader, shell, git, forge CLI or
  runtime run code, redirect traffic, change which certificates are trusted or replace a tool's configuration
  (`KODA_API_KEY`, `NODE_ENV` and `NODE_AUTH_TOKEN` are allowed). This is not every variable some tool might read, so a value is only as
  trusted as the people allowed to create secrets. Creating a secret with a refused name fails validation on
  `deliveries`.
- The runner asks for the values at each start that needs them, and koda never uses a remembered value. If the store is
  down or locked, the job fails at that start and shows the reason. A thread with variables in scope does not start:
  the message is marked as not answered and says why, so send it again when the store is back.
- Hand-outs are recorded in the activity feed as `secret.issued`, once for each job, secret and version, with the name
  and never the value.
- A job or an Ask or Full thread with variables in scope is placed only on a runner that reports it can deliver them.
  An older runner is not given such work until it is updated. This is checked when a job is placed: a secret added afterwards does not reach a
  job already placed on an older runner, which starts without it.
- A thread that waits for such an update cannot be switched to Read while its turn is queued: discard any message
  queued behind the turn and press **Stop** to cancel it, then switch the thread to Read and send the message again.
- A deleted project's secrets can no longer be reached through koda. Delete a project's secrets before deleting the
  project.

## 1. Install and pin the version

Install OpenBao 2.7.4 from the [official downloads](https://openbao.org/downloads/) or your package manager, and hold
the package at that version so an unrelated system update does not replace it (`apt-mark hold openbao`,
`dnf versionlock`, or `brew pin openbao`).

```bash
bao version
```

The steps below assume a service user `openbao` and a systemd unit (or equivalent) that runs:

```bash
bao server -config=/etc/openbao/openbao.hcl
```

> Check against the OpenBao documentation for your version: the service user, unit name and default configuration
> path that your package creates.

The server keeps secrets in memory: disable swap for the service (`MemorySwapMax=0` in systemd) or encrypt it.

## 2. Create the directories, certificate and seal key

```bash
sudo -s
install -d -m 0755 /etc/openbao /etc/openbao/tls
install -d -m 0700 -o openbao -g openbao /var/lib/openbao/data /var/log/openbao
```

The seal key is 32 random bytes:

```bash
( umask 077; openssl rand -out /etc/openbao/seal.key 32 )
chown openbao:openbao /etc/openbao/seal.key
chmod 0600 /etc/openbao/seal.key
```

Copy it once to offline storage that will never hold a snapshot.

The certificate must name both `host.docker.internal` (how the koda API reaches the server) and `127.0.0.1` (how you
do). A small private CA signs it:

```bash
cd /etc/openbao/tls

( umask 077; openssl req -newkey rsa:4096 -nodes -subj "/CN=openbao-ca" -keyout ca.key -out ca.csr )
printf 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n' > ca.ext
openssl x509 -req -in ca.csr -signkey ca.key -days 1825 -extfile ca.ext -out ca.crt

( umask 077; openssl req -newkey rsa:4096 -nodes -subj "/CN=openbao" -keyout openbao.key -out openbao.csr )
printf 'subjectAltName=DNS:host.docker.internal,DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' > openbao.ext
openssl x509 -req -in openbao.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 825 -extfile openbao.ext -out openbao.crt

chmod 0600 ca.key openbao.key
chown openbao:openbao openbao.key
chmod 0644 ca.crt openbao.crt
```

Move `ca.key` off the server. Note the expiry dates: an expired certificate makes the store unreachable for koda.

## 3. Configure and start

Copy `openbao.hcl` to `/etc/openbao/openbao.hcl`. It sets one node with integrated storage, a TLS listener on
`127.0.0.1:8200`, the `static` seal reading the key file, and a **file audit device** at
`/var/log/openbao/audit.log`.

On **Linux**, a container cannot reach the host's loopback address. Uncomment the second listener and set its address
to the gateway of Docker's default bridge:

```bash
docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}'
```

That address exists only while Docker runs, so start OpenBao after Docker. Let only local containers reach the port
(check your firewall). With Docker Desktop, keep the single loopback listener.

```bash
bao operator validate-config -config=/etc/openbao/openbao.hcl
systemctl enable --now openbao

export BAO_ADDR=https://127.0.0.1:8200
export BAO_CACERT=/etc/openbao/tls/ca.crt
bao status
```

## 4. Initialise and store the recovery keys

```bash
bao operator init -recovery-shares=5 -recovery-threshold=3
```

The output shows five recovery keys and the first root token, once. Write the recovery keys down offline, apart from
any backup and from the seal key. Do not save the output to a file on the server. Keep the root token at hand, not in a
file, until step 11 revokes it: you log in with it again in step 9.

With the static seal the server unseals itself, now and after every restart.

```bash
bao status        # Sealed: false
bao login         # paste the root token at the hidden prompt
```

`bao login` and `bao server -dev` write the token to the CLI's token helper file in the operator's home directory; use
`-no-store` (`-dev-no-store-token` for the dev server) where a token must not be left there. With `-no-store`, later
commands need the token another way, such as `BAO_TOKEN` for that shell.

## 5. Enable the everyday area

A KV version 2 mount named `everyday`:

```bash
bao secrets enable -path=everyday -version=2 kv
```

## 6. Create the production area and leave it sealed

A namespace with its own seal keeps production values under keys that the server's seal key does not open. It needs
its own Shamir key shares; an automatic seal is not available for a namespace.

```bash
bao namespace create -key-shares=3 -key-threshold=2 production
```

Store the three printed keys offline. Then seal it and confirm:

```bash
bao namespace seal production
bao namespace seal-status production      # Sealed: true
```

Leave it sealed and empty. koda does not use it in this version, and its token cannot reach it. A sealed namespace is
also sealed again after every server restart.

## 7. Confirm the audit file

The audit device comes from the `audit` stanza in `openbao.hcl`; the server refuses `bao audit enable` by default.

```bash
bao audit list
tail -n 1 /var/log/openbao/audit.log
```

Values and tokens in the file are hashed. Rotate it with your log rotation tool and send the server `SIGHUP`
afterwards. **While the file cannot be written (a full disk, wrong ownership), the server answers no requests.**

## 8. Write the policy

Copy `koda-everyday-policy.hcl` to `/etc/openbao/`:

```bash
bao policy write koda-everyday /etc/openbao/koda-everyday-policy.hcl
```

## 9. Keep a way back in

After the root token is revoked, making a new one needs **both** a login that may start the request and three recovery
keys. Set that login up now. It can do two things: start and feed a root-token request, and read the production area's
seal status (used when upgrading).

```bash
bao auth enable userpass

bao policy write koda-breakglass - <<'EOF'
path "sys/generate-root-token/attempt" {
  capabilities = ["read", "update", "delete"]
}

path "sys/generate-root-token/update" {
  capabilities = ["update"]
}

path "sys/namespaces/production/seal-status" {
  capabilities = ["read"]
}
EOF

read -rs BREAKGLASS_PASSWORD      # type a long random password
printf '%s' "$BREAKGLASS_PASSWORD" | bao write auth/userpass/users/breakglass \
  password=- token_policies=koda-breakglass token_no_default_policy=true token_ttl=15m
unset BREAKGLASS_PASSWORD
```

Prove it works before going on:

```bash
bao login -method=userpass username=breakglass
bao operator generate-root -status        # must answer without "permission denied"
bao login                                 # the root token again
```

To make a new root token later:

```bash
bao login -method=userpass username=breakglass
bao operator generate-root -init          # prints a one-time password (OTP): note it
bao operator generate-root                # repeat until complete, one recovery key each time
bao operator generate-root -decode=<encoded token> -otp=<OTP>
bao login                                 # paste the new root token
# ... do the work, then:
bao token revoke -self
```

## 10. Issue koda's token

A periodic token lives as long as it is renewed within its period. koda renews it every six hours.

`-orphan` matters: without it, revoking the root token in the next step would revoke this token too.

The API container reads the token through group 1001, the group of its user. Check that for your image, and check who
holds uid and gid 1001 on the host: any member of that group can read the token.

```bash
docker run --rm --entrypoint id <your koda API image>    # uid=1001(koda) gid=1001(koda)
getent passwd 1001; getent group 1001                    # on a Linux host
```

macOS has no `getent`. There, use:

```bash
dscl . -list /Users UniqueID | awk '$2 == 1001'
dscl . -list /Groups PrimaryGroupID | awk '$2 == 1001'
```

```bash
install -d -m 0750 -o root -g 1001 /etc/openbao/koda

( umask 077
  bao token create -orphan -no-default-policy -policy=koda-everyday \
    -period=72h -display-name=koda -field=token > /etc/openbao/koda/token )
chown root:1001 /etc/openbao/koda/token
chmod 0640 /etc/openbao/koda/token
```

Check it without putting it on a command line or on the screen: a plain `bao token lookup` prints the token in its
`id` row, so read single fields. The token will look like `s.EXAMPLE-NOT-A-REAL-TOKEN`; never paste it into a
chat, ticket or repository.

```bash
BAO_TOKEN="$(cat /etc/openbao/koda/token)" bao token lookup -field=policies    # [koda-everyday]
BAO_TOKEN="$(cat /etc/openbao/koda/token)" bao token lookup -field=period      # 259200 (72 hours, in seconds)
BAO_TOKEN="$(cat /etc/openbao/koda/token)" bao token lookup -field=orphan      # true
```

koda renews the token at every start and every six hours. It expires if koda cannot renew it for 72 hours: the API
stopped, or the store down, sealed or unreachable for that long. If it has expired, make a new root token (step 9) and issue another one.

If you will take snapshots (step 14), create that token now too.

```bash
bao policy write openbao-snapshot - <<'EOF'
path "sys/storage/raft/snapshot" {
  capabilities = ["read"]
}

path "auth/token/renew-self" {
  capabilities = ["update"]
}

path "auth/token/lookup-self" {
  capabilities = ["read"]
}
EOF

( umask 077
  bao token create -orphan -no-default-policy -policy=openbao-snapshot \
    -period=72h -display-name=snapshot -field=token > /etc/openbao/snapshot-token )
```

## 11. Revoke the root token

```bash
bao token revoke -self
```

## 12. Point koda at the store

From `docs/deployment/openbao/`:

```bash
cp secret-stores.example.json /etc/openbao/koda/secret-stores.json
cp /etc/openbao/tls/ca.crt /etc/openbao/koda/ca.crt
chmod 0644 /etc/openbao/koda/secret-stores.json /etc/openbao/koda/ca.crt
```

`/etc/openbao/koda` holds only these three files. Never put the seal key or a private key in it.

The paths inside the JSON are the paths **the API sees**. The fields of a store:

| Field | Meaning |
|---|---|
| `kind` | `openbao` |
| `address` | `https://host:port`. Plain `http` is accepted only for a loopback address |
| `mount` | The KV version 2 mount: `everyday` |
| `tokenFile` | File holding the token; read on every call, so a replaced token needs no restart |
| `caCertFile` | Optional CA certificate; read when the API starts |
| `namespace` | Optional namespace |

`bindings` says which store takes the `low` and `standard` levels. A store id is lower-case letters, digits and `-`;
`local` is reserved.

In the `api` service of your compose file, uncomment the volume and, on Linux, `extra_hosts`:

```yaml
    volumes:
      - /etc/openbao/koda:/run/openbao:ro
    extra_hosts:
      - "host.docker.internal:host-gateway"
```

and set in the `.env` beside it:

```bash
KODA_SECRET_STORES_FILE=/run/openbao/secret-stores.json
```

Then recreate the API container (`docker compose up -d api`). An invalid configuration, or a CA file that cannot be
read, is empty or is not a certificate, stops the API from starting and names the store and what is wrong. Outside Docker, set the same variable to the file's host path
and use `https://127.0.0.1:8200`. (`KODA_SECRET_STORES` takes the same JSON inline; set one of the two, not both.)

**Bindings change only by configuration and a restart.** Rebinding moves nothing: a secret stays in the store that
holds it until it is rotated, so keep that store defined. `offBoundStore` below counts such secrets.

## 13. Check the store from koda

As a signed-in user with `fleet.secret.read`, open **Admin**, **Secrets**. The **Secret stores** panel shows which store
each level is bound to and whether it is **Reachable**, **Locked** or **Unreachable**. While a bound store is locked or
unreachable, the fleet dashboard across all projects (`/admin/fleet`) also raises an item for it.

The API gives the same store information: call `GET /api/fleet/secret-stores`. The data lists each store and level:

```json
{
  "stores": [{ "id": "openbao", "kind": "openbao", "reachable": true, "locked": false }],
  "bindings": [
    { "level": "LOW", "storeId": "openbao", "offBoundStore": 0 },
    { "level": "STANDARD", "storeId": "openbao", "offBoundStore": 0 },
    { "level": "HIGH", "storeId": null, "offBoundStore": 0 }
  ]
}
```

`reachable` and `locked` do not test the token. Create a throwaway `low` secret and delete it to prove that writes work.

## 14. Take a nightly snapshot

A script run by cron or a systemd timer, as root:

```bash
#!/bin/sh
set -eu
umask 077
export BAO_ADDR=https://127.0.0.1:8200
export BAO_CACERT=/etc/openbao/tls/ca.crt
BAO_TOKEN="$(cat /etc/openbao/snapshot-token)"
export BAO_TOKEN
bao token renew > /dev/null
mkdir -p /var/backups/openbao
bao operator raft snapshot save "/var/backups/openbao/openbao-$(date +%F).snap"
```

Copy snapshots off the server and alert when the job fails. Keep them **apart from the unlock material**: never in the
same place, bucket or disk image as the seal key, the recovery keys or the production keys. A backup of the whole
host that includes `/etc/openbao/seal.key` and the storage holds both.

To restore on a new server: set it up with the **same seal key**, run `bao operator init`, log in with that temporary
root token, then:

```bash
bao operator raft snapshot restore -force openbao-YYYY-MM-DD.snap
```

The server then has the tokens, policies and recovery keys of the snapshot. Issue koda a new token if the old one has
expired.

> Check against the OpenBao documentation for your version: the restore procedure. Rehearse it before you need it.

## When the store is down or locked

koda never falls back to a remembered value.

| Situation | What koda answers |
|---|---|
| Server down, unreachable, sealed, or the token refused | Creating or rotating a secret: 503 `fleet.secrets.storeUnavailable` |
| Starting a job with variables in scope while their store is down, unreachable or locked, or refuses the token | The job fails: `spawn failed: job variables: secret store unavailable`. For the fix step of a FIX job, after the review step has run: `fix spawn failed: job variables: secret store unavailable` |
| Starting a job that is to get masked variables while their store is down, unreachable or locked, or refuses the token | The job fails: `spawn failed: masked variables: secret store unavailable` (`fix spawn failed: ...` for the fix step) |
| Starting an Ask or Full thread session with variables in scope while their store is down, unreachable or locked, or refuses the token | The thread does not start: "The secret store cannot be reached, so the thread did not start. Send the message again." |
| Level bound to no store (including `high`) | 503 `fleet.secrets.levelUnbound` |
| Server down or unreachable | `GET /api/fleet/secret-stores`: `reachable: false` |
| Server sealed ("locked") | `reachable: true`, `locked: true` |
| Wrong namespace in koda's configuration | `reachable: true`, `locked: false`; writes answer 503, and the log line says `unreachable` |
| Wrong mount in koda's configuration, or a token that is refused or expired | `reachable: true`, `locked: false`; writes answer 503, and the log line says `denied`. Tell them apart with the token check of step 10: if the token's fields read back, the token is fine and the mount name is wrong |

Listing secrets, disabling one and changing its delivery do not touch the store. Deleting a secret still succeeds; its
value stays behind in the store and the API logs a warning with the key to remove. A failed token renewal is logged as
`token renewal failed for secret store <id>`.

With the static seal, "sealed" usually means someone ran `bao operator seal` or the seal key file is missing or
unreadable: check the server log and restart the service.

## Upgrading by hand

1. Read the release notes of every version you are passing.
2. Take a snapshot (step 14).
3. Release the package hold, install the new version, and hold it again.
4. `systemctl restart openbao`, then `bao status`: `Sealed: false`.
5. Log in as break-glass, then confirm the production area is still sealed (`Sealed: true`):
   ```bash
   bao login -method=userpass username=breakglass
   bao namespace seal-status production
   ```
6. Check koda (step 13).

A downgrade is not a supported path: go back by installing the old version and restoring the snapshot.

## Masked variables

A masked variable lets a command call an API with a key that the agent does not see. The command gets a stand-in
value. nax's sandbox puts the real one into HTTPS requests to the hosts listed for that secret, and nowhere else.

### Set one up

Take a `standard` secret and turn on **Let agents use it without seeing it**, in the add form or with **Mask for
agents** in the secret's menu. **Edit hosts** changes its hosts and **Stop masking** turns it off. Each of these needs
the secret update permission (create permission for a new secret) and a fresh proof of identity.

- **Name:** it must be a name that a job variable may have.
- **Hosts:** 1 to 10 plain names such as `api.example.com`, without a wildcard, port, scheme or address. A changed
  list applies to jobs that start from then on.
- **Value:** 1 to 8192 printable ASCII characters.

`koda secret list` shows a masked secret and its hosts.

### Which jobs get it

RUN and AGENT jobs, and the fix step of a FIX job, with koda's own (native) agent. Threads, PLAN and REVIEW jobs, the
review step of a FIX job and config jobs never get it. Only the agent's sandboxed commands can use it. Quality gates,
tests and other declared commands get nothing.

It takes all of this:

- nax **0.96.22 or newer** on the runner, and the runner's secret helper switched on
  (see [Masked variables](../deployment/runner.md#masked-variables) on the runner page).
- A repository whose nax sandbox limits the network. In the repository's `.nax/config.json`:

  ```json
  { "execution": { "sandbox": { "network": { "allowedDomains": ["registry.npmjs.org"] } } } }
  ```

  List what the repository's commands need to reach. koda adds the secret's hosts for the job by itself.

Upgrade the **API first**, then the runners. An older runner leaves masked variables out without a notice.

### When a job starts without them

The job runs, without any of its masked variables, and its page says why and names them. In the job's log the line is
`masked variables withheld: <reason> (<NAME>, <NAME>)`. The reasons are checked in this order, and the first that
applies is shown.

| Reason | What it means | What to do |
|---|---|---|
| `nax_version` | The runner's nax is older than 0.96.22 | Upgrade nax on the runner, then refresh its capabilities |
| `no_helper` | The runner's secret helper is not switched on | Run `koda-runner vault enable` on the runner, then refresh its capabilities |
| `external_agent` | The job uses an external agent, such as Claude Code or Codex | Use the native agent for this job |
| `open_network` | The repository's nax config sets no `allowedDomains` | Add an allow-list, as above |
| `repository_masks` | The repository's nax config has its own `execution.sandbox.credentials` block | Remove that block to use koda's masked variables |

### When a job does not start

| The job's reason ends in | What to do |
|---|---|
| `masked variables: secret store unavailable` | Check the store (step 13). The job also ends this way when the runner cannot open the job's secret socket: check the runner log |
| `masked variables: value not usable` | **Rotate** the secret to a value of 1 to 8192 printable ASCII characters |
| `masked variables: timeout` | The value did not arrive in time. Check the store and the runner's connection to koda, then run the job again |
| `masked variables: nax config not readable` | nax could not resolve the repository's config with the job's profiles. Check it with `nax config` |

### Limits

- The agent does not see the value in its commands. Code that nax runs on the host, such as tests and quality gates,
  runs as the runner's own user, and an agent can write that code. koda cannot keep a value from host code that sets
  out to find it. Give a masked secret only the rights that a job may use.
- This limit covers every job on the same runner, those of other projects included. It also covers an external agent
  that a job whose default agent is native starts for a stage or as a fallback. To avoid both, give such secrets a
  runner of their own, and name no external agent in the configs of the jobs that run there.
- An agent can still use the key: any command may send any request to a listed host.
- A host that returns the key in a response shows it to the agent. List only API hosts that never do.
- The helper is one setting of a nax home. Of two runners that share a nax home, only the one that ran
  `koda-runner vault enable` last can mask.
- Rotating or disabling a secret reaches a running job only when nax asks again. Replace a leaked key where it was
  issued.
- Only HTTPS headers and bodies are covered. A key sent in a URL or over plain HTTP, and a certificate, cannot be
  masked.

### What is recorded and kept

A job reads each value once when it starts, and nax asks for it again when it needs it. Each hand-out of a version to
a job is recorded once in the activity feed as `secret.issued`. The value is not written into the job's profile or
environment, and the runner keeps no copy.

## Copy a secret to CI

koda can copy a stored secret to a place your CI reads, and keeps each copy equal to the stored value. Each such place
is a **target**. Only a `standard` secret can have targets, after **Copy to CI as a secret** is turned on for it. That
delivery cannot be turned off while the secret has targets.

### Targets

| Target | Where the copy goes | koda writes it with |
|---|---|---|
| GitHub repository secret | The repository's Actions secrets | The GitHub App |
| GitHub environment secret | The secrets of one environment, which must already exist | The GitHub App |
| GitLab project variable | The project's CI/CD variables, environment scope `*` | The repository's CI sync token |

Add targets in the web app: **CI targets** in the secret's menu. A repository secret can be copied to its own repository
only, a project secret to that project's repositories, and an instance-wide secret to any connected repository. A secret
cannot be moved to a narrower scope that leaves a target outside it. A secret has at most 50 targets, and one
destination belongs to one secret. The name on the forge is the secret's name unless you give another. GitHub refuses a
name that starts with `GITHUB_`.

GitLab puts every project variable into the environment of each CI job that may read it, so a name alone can change
how a job runs. koda therefore refuses some names for a GitLab target, in any case of letters: names that steer the
loader or the shell (`PATH`, `LD_*`, `BASH_ENV`), GitLab's own (`CI`, `CI_*`), names that make a language runtime or
build tool load code or change its settings (`NODE_OPTIONS`, `PYTHON*`, `NPM_CONFIG_*`), names that redirect git, SSH,
network traffic or certificate trust (`GIT_SSH_COMMAND`, `HTTPS_PROXY`, `SSL_CERT_FILE`), and names of programs that
other tools start (`PAGER`, `EDITOR`). Give the target another name. This is not every variable that some tool reads: a
value is only as trusted as the people who may change the project's secrets. GitHub gives a workflow a secret only when
the workflow asks for it by name, so these names are not refused there.

### Access for GitHub

Add these repository permissions to the GitHub App. Both are optional: add only what you use.

| Permission | Access | Needed for |
|---|---|---|
| Secrets | Read and write | Repository secrets |
| Environments | Read and write | Environment secrets |

The owner of each installation must then accept the new permissions on GitHub. Until then, only CI sync to that
installation fails. The other things koda does with the App do not ask for these permissions.

### Access for GitLab

koda needs a **CI sync token** for each GitLab repository. You reach it from a secret's **CI targets**: each GitLab
target has a button for it, and so does the add form once a GitLab repository is chosen. The button reads **Set the CI
sync token** while there is none, and **CI sync token** otherwise. Whoever may change that project's secrets can use
it. Instance administrators also find it in the repository's credentials on the fleet **Repos** page. The token needs:

- the `api` scope;
- the Maintainer role or higher on the project.

GitLab must be **17.4 or later**. koda writes variables as masked and hidden, so that the value cannot be read back in
GitLab's settings or API. An older GitLab ignores the request to hide a variable. So koda first creates the variable
with a placeholder, and writes the value only after GitLab confirms that the variable is hidden. If GitLab does not,
koda removes the variable and the target fails.

koda checks a token before it saves it. The token is kept in the `standard` store, is never shown again and is never
given to a job. koda uses it for every copy in that repository, also the copies of instance-wide secrets. Anyone who
may change that project's secrets can replace or remove it. Without the token koda can neither update nor remove the
GitLab copies. They stay as they are and remain readable, also after the secret is disabled or deleted.

GitLab cannot take every value. koda refuses a value with several lines, with spaces or other white space, with fewer
than 8 characters or with more than 10,000. koda checks this before it writes, so GitLab keeps what it had. GitLab
may also refuse to write a variable for a reason it does not name, such as a value it cannot take or the project's
limit of variables. The target then fails. In both cases, after a rotation an existing variable still holds the older
value. Only when GitLab, not koda, refused can a variable that koda was creating or replacing be left with only a
placeholder.

GitHub takes values of at most 48 KB. koda checks this before it writes.

A variable can be limited to protected branches and tags. You choose that when you add the target, and koda sends its
own setting on every write. A change made in GitLab is undone at the next write, such as a sync or a rotation: a
variable that someone marked protected there can then be read by every pipeline again. To change the setting, remove
the target and add it again with the other choice.

### Values that already exist

koda does not overwrite a value that it did not write. The target fails and says that the value is already there.
On GitLab, koda's own variables are always hidden. So a variable that is not hidden is never treated as koda's, also
under a name koda wrote before: koda neither changes nor deletes it, and removing the target leaves it where it is.
**Replace it** overwrites that value with the stored one. This cannot be undone: the old value is gone.
On GitLab before 17.4 do not use it: koda deletes the old value first and then cannot write its own.

Your consent covers one attempt. When the forge refuses the write, the consent is used up: check what is at the
destination and choose **Replace it** again. When the outcome is not known, for example because the forge did not
answer in time, koda tries again by itself and overwrites what is there. The consent is kept while koda has sent
nothing, for example while the store cannot be reached.

### Changes to the secret

| Change | What happens to the copies |
|---|---|
| Rotate | Every copy is written again with the new value |
| Disable | The copies koda wrote are removed. The targets stay |
| Enable | The copies are written again |
| Delete the secret | The copies koda wrote are removed. To keep them, clear **Also delete its copies from GitHub/GitLab** |
| Remove a target | Its copy is removed if koda wrote it. To keep it, clear **Also delete it from GitHub** (or GitLab) |

Both boxes are ticked by default. **Stop tracking** appears only on a target whose removal has not finished. It gives up
on the removal: koda forgets the target and the copy may stay on the forge.

These changes reach the forge after koda has answered, not at once.

A removal that has not finished still owns its name. Do not create your own value at that destination until the target
has left the list: koda may delete it while it finishes the removal. For the same reason koda refuses a target for
another secret at that destination while the earlier copy may still be there.

On GitLab, a removal counts as done only if koda can see that the variable is gone. When the token cannot see the
project, the target stays and reports that the destination does not exist.

**Removing a repository from koda, or deleting a project, leaves the copies on the forge.** To remove them, remove the
targets first and wait until they have left the list. Only then remove the repository. A deleted project's own secrets,
and their targets, can no longer be reached through koda, and koda no longer writes any copy into its repositories,
also not an instance-wide secret's: after a rotation the copy there still holds the older value. No target can be added
for such a repository.

An instance-wide secret's target there then fails with the reason that the repository's project was deleted, the next
time koda would have written it. A copy that was already up to date is not flagged until then. Remove the target; koda
can delete its copy while doing so. Disabling or deleting the secret still removes the copies there too.

A GitLab copy can be removed only with the repository's CI sync token, which can no longer be replaced once the project
is deleted. If the token no longer works, delete the variable in GitLab, then remove the target and choose **Stop
tracking**.

### Failures and retries

The secret's list of targets shows the state of each copy, and `koda secret list` shows the counts in its **CI** column.
A failed copy also appears on the fleet dashboard. Instance administrators are notified of each new target.

- **Temporary failures** (the store or the forge cannot be reached, or the forge answers with a server error or an
  unexpected answer) are retried with growing delays while the copy has been failing for less than 2 minutes. After
  that, a sweep that runs every 10 minutes makes one attempt for each copy that has not been tried for 10 minutes, for
  as long as it takes. A temporary failure appears on the dashboard after 15 minutes.
- **Other failures** (missing permission or token, a destination that does not exist, a value that is already there or
  that the forge cannot take) wait for a person. Fix the cause, then choose **Sync now** or run
  `koda secret sync <name>`. Rotating, disabling or enabling the secret also tries again. Saving a new GitLab token
  retries the copies that failed for lack of access.
- The sweep keeps trying to remove the copies of removed targets and deleted secrets, whatever the failure was.

**Sync now** writes every copy of the secret again, also one that reads as synced. It can be asked for once every 30
seconds for one secret.

```bash
koda secret sync <name>                                    # an instance-wide secret
koda secret sync <name> --project <slug>                   # a project's secret
koda secret sync <name> --project <slug> --repo <repoId>   # a repository's secret
koda secret sync <name> --project <slug> --project-only    # the project's own, when a repository has the same name
```

**Changed outside koda** means that GitHub no longer has the copy, or reports a change after koda's last write. koda
looks when the list of targets is opened. It does not restore the copy by itself: choose **Sync now**. This check exists
for GitHub only, because GitLab keeps no time of change for a variable.

### Who can read a CI copy

A copy leaves koda's control. Whoever can change what a pipeline runs can read it, including code that an agent wrote on
a branch or in a pull request.

- A GitHub **repository secret** can be read by any workflow run from a branch of the repository.
- A GitHub **environment secret** is safe only if the environment is limited to protected branches. This is the safer
  choice. koda neither sets nor checks that limit: set it in GitHub.
- A **GitLab variable** can be read by any pipeline, unless it is limited to protected branches and tags.

### Who may do what

| Action | What it needs |
|---|---|
| See secrets, targets and their states | `project.secret.read` or `fleet.secret.read` |
| Add or remove a target, save or remove a CI sync token, turn CI delivery on or off, rotate, disable, enable | The secret update permission and a fresh proof of identity |
| Delete a secret | The secret delete permission and a fresh proof of identity |
| Sync now | The secret update permission |

The `project.*` permissions cover a project's own secrets, and the `fleet.*` permissions cover instance-wide secrets.
By default every project role can read, **Project Admin** can change a project's secrets, and **Owner** and **Admin**
can change instance-wide secrets.

An agent cannot give a proof of identity, so it can do none of the changes that need one. An agent that holds the read
permission can see secrets and targets. One that holds the update permission can ask for a sync, which only writes
stored values to targets that already exist.

### Known limits

- After a write with no clear outcome (no answer in time, or a server error), koda leaves that target alone for up to
  15 seconds, so that a late write does not land after a newer one. In two cases a late write can still land: the forge
  applies it later than that, or a koda process stalls for longer than 15 seconds during a sync. The copy then stays
  out of step with the stored value until the secret changes or someone runs a sync.
- If the copy was removed in the meantime, or the secret disabled or deleted, such a late write leaves the value on the
  forge, and koda does not know about it. No sync removes it. When you withdraw a secret because it leaked, replace it
  where it was issued, and check on the forge that the copy is gone.
- While koda creates a GitLab variable, for the first time or on **Replace it**, the variable briefly holds a
  placeholder. If the second write fails, the placeholder stays until a retry succeeds.
- A first write that the forge refused outright, or that koda never sent, leaves the name free. When the outcome of a
  write is not known (no answer in time, a server error, an answer koda cannot read, or a GitLab placeholder that koda
  created and could not finish or remove), koda treats that name as its own from then on. A value that someone else
  creates there afterwards can then be overwritten or removed. On GitLab this applies to hidden variables only. On
  GitLab a write counts from the placeholder, which is sent before the value.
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
- koda's database holds a secret's name, level, scope, delivery choices and the key the value is filed under. It never
  holds the value, and **koda itself never displays a stored value** to any person, in any role. A value leaves the
  store only to be delivered to a job as a job variable (described below). A job can print one: see below.
- Creating, rotating, changing and deleting a secret need a fresh proof of identity (passkey, two-factor or recovery
  code, or password) from a signed-in person. These requests are limited like sign-in, to five a minute; more answer 429.
- This version accepts values at the `low` and `standard` levels. The `high` level cannot be bound, so creating a
  `high` secret answers 503.
- In the web app, a project's secrets (and its repositories') are under the project's **Settings**, **Secrets** tab.
  Instance-wide secrets and the **Secret stores** panel are under **Admin**, **Secrets** (`/admin/fleet/secrets`).
- `koda secret list` lists the instance-wide secrets and `koda secret list --project <slug>` a project's. The CLI only
  lists: create and change secrets in the web app, because every write asks for a fresh proof of identity, which the
  CLI cannot give.
- koda's secrets screens never show a stored value: it is typed once and cannot be read back, only replaced
  (**Rotate**). A job's own logs can contain a value the job printed.
- The add form offers the **Low** and **Standard** levels. **Deliver to jobs as an environment variable** is offered
  for **Low** only; a **Standard** secret has no delivery to choose yet.
- A `low` secret with the `JOB_VARIABLE` delivery reaches RUN and AGENT jobs, and the fix step of a FIX job. PLAN and
  REVIEW jobs, the review step of a FIX job, and config jobs receive none. Thread sessions do not receive them yet.
- A job gets the enabled secrets of its repository, its project and the global scope. For one name, the repository's
  secret wins over the project's, and the project's over the global one. A job of a deleted project gets none.
- A job gets every variable in its scope or none: at most 64 variables and 256 KiB (262,144 bytes) of values. Beyond
  either limit the job fails at start with `spawn failed: job variables: too many or too large` (for the fix step of a
  FIX job, `fix spawn failed: ...`).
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
  down or locked, the job fails at that start and shows the reason.
- Hand-outs are recorded in the activity feed as `secret.issued`, once for each job, secret and version, with the name
  and never the value.
- A job with variables in scope is placed only on a runner that reports it can deliver them. An older runner is not
  given such jobs until it is updated. This is checked when a job is placed: a secret added afterwards does not reach a
  job already placed on an older runner, which starts without it.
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

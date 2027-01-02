# Heartbeats

A heartbeat tells koda that something outside it ran: a backup script, a cron job, a nightly snapshot. The script calls
koda when it finishes. When the call is late, or reports a failure, koda tells the global admins.

Heartbeats are on the **Operator** page in the *Admin* group of the sidebar (`/admin/operator`).

## What this version does not do

- **No route from the internet.** The machine must already reach koda, on its network or VPN.
- **No project heartbeats.** They belong to the installation and are for global admins.
- **No cron expression.** A heartbeat has an interval and a grace period.
- **No history of calls, no duration and no output.** koda keeps the last call only. The closed
  [findings](operator.md#findings) show when a heartbeat was late or failed.
- **No pause**, and no CLI commands.

## Add a heartbeat

1. On the Operator page press **Add heartbeat** and fill in the form:

   | Field | Meaning | Limits |
   |---|---|---|
   | Name | What ran. It is in the messages. | up to 80 characters, used once |
   | Expected every | The longest normal time between two runs. | 5 minutes to 366 days |
   | Grace period | How much later a call may come, for example because the backup takes longer. | 1 minute to 7 days |

2. The next dialog shows one line. Copy it: the token in it is not shown again.

   ```sh
   your-command; curl -fsS -m 10 --retry 5 --retry-connrefused -X POST -H 'X-Heartbeat-Token: <token>' "https://koda.example.com/api/heartbeats/ping?exit=$?"
   ```

3. Put your own command in place of `your-command`, and the line in your crontab or script.
4. Run it once. The heartbeat changes from *Waiting for the first ping* to *On time*.

The address in the line is the one you opened the page at. Check that the machine with the script can reach it too.

`exit=$?` sends the exit code of the command right before it: 0 is a success, any other number a failure. Without `exit`
a call is a success.

**In a script with `set -e`** a failing command ends the script before the call. Put the line where that script is started
instead, such as in the crontab:

```text
30 2 * * * /opt/scripts/backup.sh; curl ... "https://koda.example.com/api/heartbeats/ping?exit=$?"
```

There can be 100 heartbeats.

## States

| State | When |
|---|---|
| Waiting for the first ping | No call yet, and the first one is not late. |
| On time | The last call was a success. |
| Reported a failure | The last call had an exit code other than 0. |
| Late | No call within the interval plus the grace period. This also applies after a failure, and before the first call. |

Changing the interval or the grace period starts the time again from now. Changing only the name does not.

## What happens when one is missed

- The check **Heartbeats** opens a [finding](operator.md#findings), an error, within about a minute. The fleet overview
  shows it too.
- Every global admin gets a notification of the category *Fleet health*, in koda and by e-mail or
  [Telegram](telegram.md) as each has chosen. A heartbeat that failed and is then also late sends no second message.
- Both close by themselves after the next call that reports a success.

Switching off the check *Heartbeats* hides the finding. The notification still comes. To stop both, delete the heartbeat.

A call that was sent while koda was down is lost once its retries are used up, so a heartbeat can be late although the
script ran. After a start koda waits before it sends such a message, but it cannot know about the lost call. When the
computer that runs koda only slept, koda knows: a heartbeat whose call was expected in that time sends no message until
its next call is due, and one whose grace period was cut short gets the lost time again. The finding opens all the same.

## The token

The token can only report its own heartbeat. It reads nothing. koda stores a hash of it, so nobody can look it up later.

**New token** replaces it at once: a script with the old one gets an error until you change its line. Keep the token in
the header, as in the line above, and never in the address, because addresses end up in logs.

## When a call fails

| Answer | Why |
|---|---|
| 204 | Stored. |
| 400 | `exit` is not a whole number from 0 to 255. |
| 401 | The header is missing, or no heartbeat has this token. |
| 429 | More than 60 calls in a minute from one address. |

## Permissions

All keys are global. A role in a project does not give them.

| Key | Allows |
|---|---|
| `fleet.heartbeat.read` | Seeing the section. |
| `fleet.heartbeat.create` | Adding a heartbeat. |
| `fleet.heartbeat.update` | Changing the name, the interval and the grace period. |
| `fleet.heartbeat.token.rotate` | Making a new token. |
| `fleet.heartbeat.delete` | Deleting a heartbeat. |

A policy can require an approval for each of the last four. The audit log records these four, never a token. It does not
record the calls of the scripts.

# Telegram

koda can send you messages on Telegram: what needs you, at once, and a digest once a day. Each user connects a chat of
their own. An admin sets up the bot first.

## What this version does not do

- **No commands and no answers.** The bot only takes the code that connects a chat. Approve a job or answer a mission in
  koda, through the link in the message.
- **No groups or channels**, and one chat per user.
- **No message per operator finding.** [Findings](operator.md) are in the digest.
- **No quiet hours**, and no list of sent messages in the web app.
- Messages are in English only.

## Set up the bot

You need access to the environment of the API.

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot` and follow the questions. It answers with a
   token.
2. Set these variables on the API:

   | Variable | Value |
   |---|---|
   | `TELEGRAM_BOT_TOKEN` | The token from BotFather. Empty means Telegram is off. |
   | `WEB_PUBLIC_URL` | The address people open koda at. Every message has a link that starts with it. Required with a token. |

   The compose files in this repository pass both to the `api` service. If you keep a compose file of your own, add this
   line to the environment of `api`:

   ```yaml
   TELEGRAM_BOT_TOKEN: ${TELEGRAM_BOT_TOKEN:-}
   ```

3. Start the API again. With docker compose use `docker compose up -d api`: a `restart` does not read a changed `.env`.

The API does not start with a value that is not a bot token, or with a token and no `WEB_PUBLIC_URL`. The error names the
variable, never its value.

**Use a bot for this koda only.** Two programs that read the same bot take each other's messages, and a connect code can
get lost. So a test and a production koda need a bot each, and so does nax if it uses Telegram.

The API must reach `https://api.telegram.org`. Telegram does not need to reach koda. A link in a message opens only on a
device that can reach the address in `WEB_PUBLIC_URL`, for example on your network or VPN.

### Change or remove the token

The token is a password: who has it can send messages as the bot. It is in the environment, not in the
[secret store](secret-store-openbao.md), so that koda can still write to you while that store is locked.

To change it, revoke it in BotFather, set the new one and start the API again. Chats stay connected as long as it is the
same bot. Messages that could not go out meanwhile are sent then, and the missed digests come as one, for the last 7 days
at most. With a different bot, each user connects again. To switch Telegram off for everyone, empty the variable and start
the API again.

## Connect your chat

1. Open *Notification settings* (`/settings/notifications`) and press **Connect Telegram**.
2. Press **Open Telegram**, then **Start** in the chat with the bot. Or send the command on the page, `/start` and a code,
   to the bot yourself.
3. The bot answers *This chat is connected to koda.* and the page shows the name of the chat.

The code works once, for 10 minutes. Do not share it: who sends it to the bot gets your messages. It must come from a
private chat; the bot does not answer anything else.

**Disconnect** ends the connection. A password reset does not. A disabled account gets no messages.

## Choose what arrives

Each category in *Notification settings* has a **Telegram** box:

| Category | Telegram at first |
|---|---|
| Fleet needs you | on |
| Fleet health | on |
| Reminders | on |
| Assigned to me | off |
| Mentions | off |
| Watched tickets | off |

**In-app comes first:** a category with *In-app* switched off creates no notification, so nothing goes to Telegram either.

A message has the title of the notification, its text if it has one, and a link. It is sent within seconds; e-mail waits
longer. A notification you have already read in koda is not sent.

### Minimal text

Telegram's servers can read what a bot sends. With **Minimal text** on, a message carries a count and a link, and no names
or titles:

```text
koda needs you: 1 notification
https://koda.example.com/notifications
```

The digest is then one line with the number of things that need you, and a link.

## The daily digest

A new chat gets the digest at 08:00 in the time zone of the browser that connected it. Change the time and the zone, or
switch the digest off, in the same section. The categories above do not change the digest.

```text
koda digest, 2027-01-15

Needs you
- Approvals: 2
- Mission Billing cleanup (shop): paused, budget
- Failed or blocked jobs: 1

Waiting on you
- Unreleased: acme/web, 14 commits since v0.7.0, waiting 9 days
- Not deployed: production of acme/web runs 0.6.0, latest is v0.7.0

What ran
- Jobs: 5, 4 completed, 1 failed, $1.32
- Mission Search (docs): 2 phases, $0.84 of $5.00

Operator
- Open findings: 1, 1 error. Opened: 2, closed: 1
- Runner health: build-1
- Actions: 1 job stopped, 1 CI run passed after a rerun

Reminders due
- Renew the certificate

https://koda.example.com/
```

- **Needs you** is what the home page shows at that moment, without assigned tickets.
- **Waiting on you** lists [work that waits for a release or a deployment](operator.md#unreleased-and-undeployed-work), the
  oldest first. It is there only for users who can see the Operator page, and *Operator* does not count it again.
- **What ran** covers the time since the last digest, for the projects you can see. The first digest covers 24 hours, and
  none covers more than 7 days. Chat threads are left out, and the jobs of a mission count in the line of that mission.
- **Operator** is there only for users who can see the [Operator page](operator.md#permissions). *Actions* counts the jobs
  it stopped, the runners it restarted, the CI runs that passed after a rerun, the jobs whose leftover processes it
  stopped, and the actions that failed, since the last digest.
- **Reminders due** lists your own [reminders](reminders.md) that you have not marked as done.

A list shows five lines, then how many more there are. A section with nothing to say is left out. When all are empty, the
digest says *Nothing to report.*, so a missing digest means that something is wrong.

When koda was down at the time of the digest, it sends one after the start, not one for each day it missed.

## When messages do not arrive

| What you see | Why, and what to do |
|---|---|
| *Telegram is not set up on this koda.* | The API has no token. Check that the variable reaches the `api` container, not only `.env`. |
| *Connect Telegram* reports an error | Telegram did not answer, or refused the token. Check the token and the way out to `api.telegram.org`. |
| Nothing is sent, and the API log says *Telegram refused the bot token* | The token was revoked or is wrong. Correct it and start the API again. Messages wait until then. |
| The page keeps waiting for the code | Another program reads the same bot, or the bot has a webhook. The API log says *Telegram updates could not be read* when Telegram refuses. |
| *Telegram refuses messages to ...* | The bot was blocked, or the chat deleted. Allow the bot in Telegram, then **Connect again**. Your settings are kept. |
| Connected, but nothing comes | Check the *Telegram* and *In-app* boxes of the category. |

With `FLEET_SWEEP_ENABLED=false` koda takes no codes and sends nothing.

A message that cannot be sent is tried up to five times over about half an hour, then given up. Waiting for
a correct token does not count as a try. The notification stays in koda. When the API stops at the wrong moment, a message can arrive twice.

When koda itself is down, it cannot tell you. Watch `/api/health` from outside if that matters to you.

## Audit

The audit log records connecting, disconnecting and each change of the Telegram settings. It does not hold the code.

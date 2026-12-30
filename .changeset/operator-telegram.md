---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
---

**koda reaches you on Telegram.** Connect a chat under *Notification settings*, and what needs you arrives there at once. Once a day koda sends a digest: what needs you, what ran and what the operator found. See `docs/guides/telegram.md`.

- **Off until you set it up:** create a bot with BotFather and set `TELEGRAM_BOT_TOKEN` on the API. It also needs `WEB_PUBLIC_URL`, for the links. If you keep a compose file of your own, add the variable to its `api` service.
- **One bot per koda.** Two programs that read the same bot take each other's messages.
- **You choose per category** what goes to Telegram. *Fleet needs you* and *Fleet health* start switched on. *Minimal text* keeps names and titles out of the messages.
- **Upgrade the API first:** it adds database migrations.

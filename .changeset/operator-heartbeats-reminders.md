---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
"@nathapp/koda-cli": minor
---

**koda notices when a backup or cron job did not run, and reminds you of dates.** See `docs/guides/heartbeats.md` and `docs/guides/reminders.md`.

- **Heartbeats**, on the *Operator* page: add one, and put the line koda shows into your script. koda tells the global admins when the call is late or reports a failure. The machine must be able to reach koda.
- **Reminders**, a new page for every user: once, every month or every 3 months, in koda, by e-mail, on Telegram and in the daily digest. Only you see yours.
- **The operator has a seventh check**, *Heartbeats*. `koda fleet status` words it too.
- **Upgrade the API first:** it adds two database migrations.

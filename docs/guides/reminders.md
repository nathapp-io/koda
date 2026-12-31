# Reminders

A reminder is a text and a date. On that day koda tells you, in the app, by e-mail, on Telegram and in the daily digest.
Every user has their own under **Reminders** in the sidebar (`/reminders`). Nobody else sees them, not even an admin.

## What this version does not do

- **No reminders for somebody else** or for a group.
- **No weekly, yearly or custom repeat**, no end date of a repeat and no snooze. To move a reminder, change its date.
- **No reminders from an agent, a thread, the CLI or Telegram.** Create and finish them in the web app.
- **No cleaning up.** Done reminders stay until you delete them.

## Add a reminder

Press **Add reminder** and fill in the text, the date, the time (09:00 at first), the time zone (that of your browser at
first), the repeat and, if you like, a project. The project is only a label: its members do not see the reminder.

A reminder repeats *every month* or *every 3 months* on the same day. In a month that is too short it comes on the last
day, so one for the 31st of January comes on the last day of February and then on the 31st of March. When the clocks
change and the time does not exist on that day, it comes at the next time that does.

A date in the past is accepted only with a repeat. You can have 200 open reminders.

## When it is due

Within about a minute of its time the reminder is marked **Due** and you get a notification of the category *Reminders*. That
category is on at first for the app, e-mail and Telegram. Change it under *Notification settings*.

Press **Done** to finish it. A repeated one stays open with its next date. A due reminder also stands in the
[daily digest](telegram.md#the-daily-digest), each day until you press Done.

- When a repeated reminder comes due again before you pressed Done, there is still one, with the newer date.
- When koda was down at the time, the reminder is due after the start: once, not once for each date that was missed.
- Changing the date, time, time zone or repeat sets a new date. The reminder is then no longer due, and a done one opens
  again. Changing only the text or the project keeps it as it is.

With `FLEET_SWEEP_ENABLED=false` no reminder comes due.

The audit log records each change, never the text.

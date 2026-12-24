---
"@nathapp/koda-web": patch
---

Dialogs are modal again: each one dims the page behind it, keeps the keyboard focus inside, and no longer closes when the focus moves elsewhere. The shared dialog passed a missing setting on as "not modal". This is why a dialog opened from a menu item closed by itself within a moment: Rotate key, Edit roles and Delete on the agents page, and Raise cap and Archive in a thread's menus. When such a dialog closes, the focus goes back to the menu's button.

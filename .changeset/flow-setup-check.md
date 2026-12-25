---
"@nathapp/koda-api": patch
---

Starting a flow now checks the repository's default branch first. When the branch is not protected, the start is refused at once and the message names the repository, because the flow's last step, the fix, would be refused anyway. This covers every way to start a flow: a thread, the approval bar, the assistant, nax, and a hand-over from nax chat. A repository that allows fixes on an unprotected default branch starts as before, and so does one koda cannot check at that moment.

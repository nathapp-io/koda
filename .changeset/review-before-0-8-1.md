---
"@nathapp/koda-api": patch
---

Fixes from the review before the release.

- The VCS webhook ignores a delivery (pull request, issue or push) for another repository than the connected one. Before, an organisation webhook with the same secret could move the tickets of a pull request with the same number.
- An approval card hides nothing but the secret. Before, a quote or bracket that never closed after a word such as `token=` hid the rest of that text. A longer hidden value now says how many characters it has, one over 2,000 characters hides its first word only, and comments show invisible characters too.
- Retrying a flow's review or fix step takes its stopped tickets back to work, so the merge moves them.
- A closed pull request is still followed for 30 days, so its tickets move when it is opened again and merged.
- No false "heartbeat late" after the host slept through the end of the grace time.
- The card of a flow start names the ticket that an earlier, stopped flow left, and 20 named tickets no longer stop the flow.

If the connected GitHub repository was renamed or moved, update the connection: deliveries under the new name are ignored until then.

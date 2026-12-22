---
"@nathapp/koda-api": patch
---

The outbox now counts a delivery attempt when an event is claimed, so an event whose handler crashes the API is marked dead after 8 attempts instead of being retried forever (#726). An event delivered at the first try now shows 1 attempt instead of 0 on the admin outbox page. The relay claims up to 16 events per cycle, down from 20.

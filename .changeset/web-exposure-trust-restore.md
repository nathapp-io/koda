---
"@nathapp/koda-runner": patch
---

Keep a thread's web reads and trust grants across a runner restart. The stored web exposure now restores the reads, read count, "until next read" grant and sandbox-escape grant that nax-agent 0.96.9 writes, validated strictly; a file written before those fields existed still restores without them.

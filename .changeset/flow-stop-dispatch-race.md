---
"@nathapp/koda-api": patch
---

Stopping a flow at the same moment it dispatched its next step no longer leaves that step job running: when the flow finds itself stopped while recording the step, it cancels the job it just dispatched (#721).

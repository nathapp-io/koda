---
"@nathapp/koda-runner": patch
---

A publish removes only the mocks its own thread committed. When a second thread works on the same feature, the mocks the first one committed stay, and an agent's change to one of them is not published. A mock last committed by a person stays too.

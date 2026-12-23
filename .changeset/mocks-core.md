---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
"@nathapp/koda-runner": patch
---

Thread agents can now show their ideas as HTML mocks. In a repository or project thread, an agent publishes a mock with `koda_publish_mock` and revises it with `koda_edit_mock`; each change is a numbered version. A card for each version appears in the thread, a Mocks tab lists the thread's mocks, and the viewer shows any version at phone, tablet or desktop width.

A mock runs in a locked frame: it cannot read koda's cookies or storage, call the koda API, or navigate away, and its bytes are only ever served as a download. It can still contact an outside host when opened (through WebRTC or a link hint), so do not type real passwords or secrets into a mock.

Two new permissions, `mock.read` and `mock.create`. The seeded roles that read threads already read mocks, and the Developer role creates them. A custom role that names thread permissions one by one needs both keys added by hand.

Upgrade runners together with the API: an older runner offers the mock tools without keeping mock content out of the thread stream.

Also in this release: secret masking in agent tool results no longer treats ordinary words containing `sk-` (such as `task-card`) as keys, and no longer slows down on very long token-like text.

# Project knowledge search

Phase 6 of the [workflow redesign](./GUIDED-DISPATCH.md).

## Goal

Start with one question in the project's Knowledge section. Find related documents, decisions, symbols and tickets without opening each tool first. Preserve existing specialist pages, permission checks and URLs.

## Interaction

- Open Project search from the sidebar or command palette. Use Shift+Enter in the palette to carry over the typed query. Submit with Enter or Search on the page. Store the submitted query in the URL for Back and shared links. Opening a link runs a fresh search under the viewer's grants. The common limit is 100 characters.
- Show a short preview per source. Filter locally to one source for the full returned list. Cap each request at 20 and identify bounded or degraded results. Preserve each service's ranking. Scores from different services cannot be compared.
- Render results as they arrive. Keep successes visible when a service fails, with retry for that source alone. Distinguish missing permissions, an empty index, no matches and temporary failures. Discard responses from previous searches.
- Read excerpts as plain text. Open ticket references and symbol details in the project. Never construct external destinations from indexed content.

## Source contracts

| Group | Project permission | Scope |
| --- | --- | --- |
| Documents | kb.search | Document and manual hits from KB hybrid search. Exclude mixed ticket and code hits. |
| Repository docs | fleet.knowledge.read | Indexed documents only. Explain an empty corpus or lexical fallback. |
| Memory | memory.read | Project records only, excluding mirrored ticket statuses and personal notes. |
| Code | codeintel.read | Indexed symbol names. |
| Tickets | ticket.read | Server-side title search or exact ticket reference. |

The existing KB search accepts an optional `source` value of `documents` to restrict candidates before ranking. Mixed searches also require the viewer’s ticket and code grants for those sources. No persisted search history or global index. Test independent grants, stale results, direct navigation, empty and failed sources, retries, English and Chinese labels, and narrow screens.

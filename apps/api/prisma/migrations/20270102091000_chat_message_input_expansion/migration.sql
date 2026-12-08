-- thread-mcp-composer US-006: the notes the runner reported for one user message's expanded input — the prompt it
-- rendered (`{ serverId, name }`) and the `@server:uri` mentions it expanded (`{ ref, status, note }`, capped at 50
-- mentions, 1,200-character refs and 300-character notes by the API parser). Only the notes are stored, never the
-- expanded body the model read.
--
-- Additive: a nullable column, so no existing row is rewritten and a message no `input_expanded` line named answers
-- NULL, which is what every message read reports as `inputExpansion: null`.
ALTER TABLE "ChatMessage"
  ADD COLUMN "inputExpansion" JSONB;

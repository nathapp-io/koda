-- thread-todo: the agent's current todo list, folded from the thread stream's `todo_list` lines.
--
-- `{ items, source, updatedAt }`: the items the agent last reported (at most 30, each a short text and one of
-- `pending` | `in_progress` | `completed`), the source it came from (`tool` for the native todo tool, `acp` for an
-- ACP plan) and the time the runner wrote or the fold stamped. Only the current list is kept — no per-turn or
-- per-message history — and a `todo_list` line with no items clears the column (SQL NULL), which is what the page
-- reads as "no panel". The fold writes it only for a current attempt: a terminal job's or an older lease epoch's
-- replay leaves the column as it is, and archiving or closing a thread keeps it.
--
-- Additive: a nullable column, so no existing row is rewritten and no default is needed.
ALTER TABLE "ChatThread"
  ADD COLUMN "todos" JSONB;

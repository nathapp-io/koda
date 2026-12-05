-- thread-steer: a waiting message remembers the message whose turn it was joined into.
--
-- `batchLeadId` names a `ChatMessage` of the same thread with no foreign key, as `FleetJob.threadId` and the
-- author columns carry their ids: the lead is an ordinary message that may be discarded or errored before the
-- joined ones start, and a deleted row must not cascade the waited messages away with it. Null is the normal
-- value — a message that starts its own turn, and every row written before this feature, is not joined.
--
-- Additive: a nullable column, so no existing row is rewritten and no default is needed. The status values
-- (`steering`, `waiting`, `steered`, `discarded`) need no migration: `ChatMessage.status` is a plain string.
ALTER TABLE "ChatMessage"
  ADD COLUMN "batchLeadId" TEXT;

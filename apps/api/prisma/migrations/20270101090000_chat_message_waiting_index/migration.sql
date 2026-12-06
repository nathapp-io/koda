CREATE INDEX IF NOT EXISTS "ChatMessage_waiting_createdAt_idx" ON "ChatMessage" ("createdAt") WHERE "status" = 'waiting';

-- Operator telegram (US-007): a chat Telegram refused whose link could not be blocked yet. The
-- dispatcher writes it when the block write fails and clears it once the block lands, so a restart
-- does not forget the refusal. Additive: one new table and its foreign key, hanging on "User" with a
-- cascade. "linkedAt" is the connection version that was refused: a later connection of the same chat
-- is a new one and is not blocked by this obligation.
-- CreateTable
CREATE TABLE "TelegramBlockObligation" (
    "userId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "linkedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TelegramBlockObligation_pkey" PRIMARY KEY ("userId")
);

-- AddForeignKey
ALTER TABLE "TelegramBlockObligation" ADD CONSTRAINT "TelegramBlockObligation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Heartbeats (US-001): one table. Additive: no existing table or row changes. `name` and `tokenHash`
-- are unique; `tokenHash` is `hashSecret` of the token, which is never stored.
-- CreateTable
CREATE TABLE "Heartbeat" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "intervalSec" INTEGER NOT NULL,
    "graceSec" INTEGER NOT NULL,
    "expectedFrom" TIMESTAMP(3) NOT NULL,
    "lastPingAt" TIMESTAMP(3),
    "lastPingOk" BOOLEAN,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Heartbeat_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Heartbeat_name_key" ON "Heartbeat"("name");

-- CreateIndex
CREATE UNIQUE INDEX "Heartbeat_tokenHash_key" ON "Heartbeat"("tokenHash");

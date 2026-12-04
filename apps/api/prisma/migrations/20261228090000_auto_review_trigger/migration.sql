CREATE TABLE "FleetReviewSetting" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "trigger" TEXT NOT NULL DEFAULT 'interval',
    "intervalMinutes" INTEGER NOT NULL DEFAULT 5,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FleetReviewSetting_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "FleetRepo"
    ADD COLUMN "autoReviewTrigger" TEXT,
    ADD COLUMN "autoReviewIntervalMinutes" INTEGER,
    ADD COLUMN "autoReviewLastPolledAt" TIMESTAMP(3);

CREATE INDEX "FleetRepo_autoReview_autoReviewLastPolledAt_idx"
    ON "FleetRepo"("autoReview", "autoReviewLastPolledAt");

ALTER TABLE "FleetRepoGitlabCredential"
    ADD COLUMN "encryptedWebhookSecret" TEXT;

-- CreateTable
CREATE TABLE "UsageReport" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "documentId" TEXT,
    "tenantCode" TEXT,
    "purpose" TEXT NOT NULL,
    "batch" BOOLEAN NOT NULL DEFAULT false,
    "model" TEXT NOT NULL,
    "calls" INTEGER NOT NULL,
    "inputTokens" INTEGER NOT NULL,
    "outputTokens" INTEGER NOT NULL,
    "cachedInputTokens" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "UsageReport_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UsageReport_sentAt_nextAttemptAt_idx" ON "UsageReport"("sentAt", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "UsageReport_caseId_idx" ON "UsageReport"("caseId");

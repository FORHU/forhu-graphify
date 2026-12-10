-- CreateEnum
CREATE TYPE "BatchItemStatus" AS ENUM ('PENDING', 'SUBMITTED', 'DONE', 'SKIPPED', 'FAILED');

-- CreateEnum
CREATE TYPE "ExtractionBatchStatus" AS ENUM ('SUBMITTED', 'COMPLETED', 'FAILED');

-- CreateTable
CREATE TABLE "BatchItem" (
    "documentId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "revision" TEXT NOT NULL,
    "status" "BatchItemStatus" NOT NULL DEFAULT 'PENDING',
    "batchId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BatchItem_pkey" PRIMARY KEY ("documentId")
);

-- CreateTable
CREATE TABLE "ExtractionBatch" (
    "id" TEXT NOT NULL,
    "openaiBatchId" TEXT NOT NULL,
    "status" "ExtractionBatchStatus" NOT NULL DEFAULT 'SUBMITTED',
    "requestCount" INTEGER NOT NULL,
    "documentCount" INTEGER NOT NULL,
    "openaiStatus" TEXT,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "ExtractionBatch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BatchItem_status_createdAt_idx" ON "BatchItem"("status", "createdAt");

-- CreateIndex
CREATE INDEX "BatchItem_batchId_idx" ON "BatchItem"("batchId");

-- CreateIndex
CREATE UNIQUE INDEX "ExtractionBatch_openaiBatchId_key" ON "ExtractionBatch"("openaiBatchId");

-- CreateIndex
CREATE INDEX "ExtractionBatch_status_idx" ON "ExtractionBatch"("status");

-- AddForeignKey
ALTER TABLE "BatchItem" ADD CONSTRAINT "BatchItem_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "GraphDocument"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BatchItem" ADD CONSTRAINT "BatchItem_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "ExtractionBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

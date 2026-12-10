-- pgvector, for GraphDocument.centroid (the average of the API's chunk embeddings).
CREATE EXTENSION IF NOT EXISTS vector;

-- CreateEnum
CREATE TYPE "GraphDocumentStatus" AS ENUM ('ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "EdgeKind" AS ENUM ('DUPLICATE', 'VERSION_OF', 'SIMILAR_CONTENT', 'SHARES_ENTITY', 'REFERENCES', 'SAME_THREAD', 'SAME_EVENT');

-- CreateEnum
CREATE TYPE "EdgeProvenance" AS ENUM ('EXTRACTED', 'INFERRED', 'AMBIGUOUS');

-- CreateEnum
CREATE TYPE "CaseBuildStatus" AS ENUM ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED');

-- CreateTable
CREATE TABLE "GraphDocument" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "tenantCode" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mimeType" TEXT,
    "extractionRevision" TEXT,
    "contentHash" TEXT,
    "simhash" BIGINT,
    "centroid" vector(1536),
    "status" "GraphDocumentStatus" NOT NULL DEFAULT 'ACTIVE',
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GraphDocument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DocumentEdge" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "sourceDocId" TEXT NOT NULL,
    "targetDocId" TEXT NOT NULL,
    "kind" "EdgeKind" NOT NULL,
    "weight" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "confidence" DOUBLE PRECISION NOT NULL,
    "provenance" "EdgeProvenance" NOT NULL,
    "reason" TEXT NOT NULL,
    "evidence" JSONB NOT NULL DEFAULT '[]',
    "hiddenByClient" BOOLEAN NOT NULL DEFAULT false,
    "model" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DocumentEdge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CaseBuild" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "CaseBuildStatus" NOT NULL DEFAULT 'PENDING',
    "readySetFingerprint" TEXT,
    "tokensIn" INTEGER NOT NULL DEFAULT 0,
    "tokensOut" INTEGER NOT NULL DEFAULT 0,
    "costUsd" DECIMAL(10,6) NOT NULL DEFAULT 0,
    "errorCode" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "CaseBuild_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProcessedEvent" (
    "eventId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProcessedEvent_pkey" PRIMARY KEY ("eventId")
);

-- CreateIndex
CREATE INDEX "GraphDocument_caseId_idx" ON "GraphDocument"("caseId");

-- CreateIndex
CREATE INDEX "GraphDocument_caseId_contentHash_idx" ON "GraphDocument"("caseId", "contentHash");

-- CreateIndex
CREATE INDEX "DocumentEdge_caseId_idx" ON "DocumentEdge"("caseId");

-- CreateIndex
CREATE INDEX "DocumentEdge_targetDocId_idx" ON "DocumentEdge"("targetDocId");

-- CreateIndex
CREATE UNIQUE INDEX "DocumentEdge_sourceDocId_targetDocId_kind_key" ON "DocumentEdge"("sourceDocId", "targetDocId", "kind");

-- CreateIndex
CREATE INDEX "CaseBuild_caseId_idx" ON "CaseBuild"("caseId");

-- CreateIndex
CREATE UNIQUE INDEX "CaseBuild_caseId_version_key" ON "CaseBuild"("caseId", "version");

-- AddForeignKey
ALTER TABLE "DocumentEdge" ADD CONSTRAINT "DocumentEdge_sourceDocId_fkey" FOREIGN KEY ("sourceDocId") REFERENCES "GraphDocument"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocumentEdge" ADD CONSTRAINT "DocumentEdge_targetDocId_fkey" FOREIGN KEY ("targetDocId") REFERENCES "GraphDocument"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- HNSW cosine index for nearest-document lookups (SIMILAR_CONTENT, VERSION_OF). Prisma cannot declare
-- pgvector operator classes, so it lives only here, like ilovelawyer-api's CaseDocumentChunk index.
CREATE INDEX "GraphDocument_centroid_hnsw_idx" ON "GraphDocument" USING hnsw ("centroid" vector_cosine_ops);

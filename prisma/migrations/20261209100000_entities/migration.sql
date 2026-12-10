-- CreateEnum
CREATE TYPE "EntityType" AS ENUM ('PERSON', 'ORGANIZATION', 'DATE', 'EVENT', 'AMOUNT', 'ADDRESS', 'ACCOUNT_OR_ID', 'DOCUMENT_REF', 'LAW_OR_CLAUSE');

-- CreateEnum
CREATE TYPE "MentionRole" AS ENUM ('SELF', 'CITED');

-- AlterTable
ALTER TABLE "GraphDocument" ADD COLUMN     "entitiesRevision" TEXT,
ADD COLUMN     "threadKey" TEXT;

-- CreateTable
CREATE TABLE "Entity" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "type" "EntityType" NOT NULL,
    "canonicalName" TEXT NOT NULL,
    "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "normalizedKey" TEXT NOT NULL,
    "idf" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "documentCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Entity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Mention" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "chunkIndex" INTEGER NOT NULL,
    "page" INTEGER,
    "text" TEXT NOT NULL,
    "quote" TEXT NOT NULL,
    "role" "MentionRole",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Mention_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Entity_caseId_idx" ON "Entity"("caseId");

-- CreateIndex
CREATE UNIQUE INDEX "Entity_caseId_type_normalizedKey_key" ON "Entity"("caseId", "type", "normalizedKey");

-- CreateIndex
CREATE INDEX "Mention_caseId_idx" ON "Mention"("caseId");

-- CreateIndex
CREATE INDEX "Mention_documentId_idx" ON "Mention"("documentId");

-- CreateIndex
CREATE INDEX "Mention_entityId_idx" ON "Mention"("entityId");

-- CreateIndex
CREATE INDEX "GraphDocument_caseId_threadKey_idx" ON "GraphDocument"("caseId", "threadKey");

-- AddForeignKey
ALTER TABLE "Mention" ADD CONSTRAINT "Mention_entityId_fkey" FOREIGN KEY ("entityId") REFERENCES "Entity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Mention" ADD CONSTRAINT "Mention_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "GraphDocument"("id") ON DELETE CASCADE ON UPDATE CASCADE;


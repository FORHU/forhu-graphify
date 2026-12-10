import { BatchItemStatus } from "@prisma/client";
import prisma from "../lib/prisma";
import { BATCH_MAX_ATTEMPTS } from "../constants/thresholds.constants";

export interface QueuedItem {
  documentId: string;
  caseId: string;
  revision: string;
  attempts: number;
}

const itemSelect = { documentId: true, caseId: true, revision: true, attempts: true } as const;

/** The backfill's documents waiting for, or sent in, an OpenAI batch (services/batch-extract.service.ts). */
export default class BatchRepo {
  /** Queues a document for the next batch. One already waiting or sent for the same text is left alone;
   * a finished, skipped or failed one is queued again (a second backfill run retries it). */
  static async enqueue(documentId: string, caseId: string, revision: string): Promise<void> {
    const existing = await prisma.batchItem.findUnique({ where: { documentId }, select: { status: true, revision: true } });
    const inFlight = existing && (existing.status === "PENDING" || existing.status === "SUBMITTED") && existing.revision === revision;
    if (inFlight) return;
    await prisma.batchItem.upsert({
      where: { documentId },
      create: { documentId, caseId, revision },
      update: { caseId, revision, status: "PENDING", batchId: null, attempts: 0, note: null },
    });
  }

  static async pendingSummary(): Promise<{ count: number; oldest: Date | null }> {
    const [count, oldest] = await Promise.all([
      prisma.batchItem.count({ where: { status: "PENDING" } }),
      prisma.batchItem.findFirst({ where: { status: "PENDING" }, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
    ]);
    return { count, oldest: oldest?.createdAt ?? null };
  }

  static listPending(limit: number): Promise<QueuedItem[]> {
    return prisma.batchItem.findMany({ where: { status: "PENDING" }, orderBy: { createdAt: "asc" }, take: limit, select: itemSelect });
  }

  /** Records a sent batch and marks its documents SUBMITTED, in one transaction. */
  static async recordSubmitted(openaiBatchId: string, documentIds: string[], requestCount: number): Promise<string> {
    return prisma.$transaction(async (tx) => {
      const batch = await tx.extractionBatch.create({ data: { openaiBatchId, requestCount, documentCount: documentIds.length } });
      await tx.batchItem.updateMany({
        where: { documentId: { in: documentIds } },
        data: { status: "SUBMITTED", batchId: batch.id, attempts: { increment: 1 } },
      });
      return batch.id;
    });
  }

  static listOpenBatches() {
    return prisma.extractionBatch.findMany({ where: { status: "SUBMITTED" }, orderBy: { submittedAt: "asc" }, select: { id: true, openaiBatchId: true, openaiStatus: true } });
  }

  static async setOpenaiStatus(id: string, openaiStatus: string): Promise<void> {
    await prisma.extractionBatch.update({ where: { id }, data: { openaiStatus } });
  }

  static async finishBatch(id: string, status: "COMPLETED" | "FAILED", openaiStatus: string): Promise<void> {
    await prisma.extractionBatch.update({ where: { id }, data: { status, openaiStatus, finishedAt: new Date() } });
  }

  static listSubmitted(batchId: string): Promise<QueuedItem[]> {
    return prisma.batchItem.findMany({ where: { batchId, status: "SUBMITTED" }, select: itemSelect });
  }

  /** DONE or SKIPPED: nothing more to do for this document's queued text. */
  static async settle(documentId: string, status: Extract<BatchItemStatus, "DONE" | "SKIPPED">, note: string | null = null): Promise<void> {
    await prisma.batchItem.updateMany({ where: { documentId }, data: { status, note } });
  }

  /** Back to PENDING for the next batch, or FAILED once it has been sent BATCH_MAX_ATTEMPTS times. */
  static async release(item: QueuedItem, note: string): Promise<void> {
    const status = item.attempts >= BATCH_MAX_ATTEMPTS ? "FAILED" : "PENDING";
    await prisma.batchItem.updateMany({ where: { documentId: item.documentId }, data: { status, note, batchId: status === "PENDING" ? null : undefined } });
  }

  static async countsByStatus(): Promise<Record<string, number>> {
    const rows = await prisma.batchItem.groupBy({ by: ["status"], _count: { _all: true } });
    return Object.fromEntries(rows.map((r) => [r.status, r._count._all]));
  }

  static recentBatches(limit: number) {
    return prisma.extractionBatch.findMany({ orderBy: { submittedAt: "desc" }, take: limit });
  }
}

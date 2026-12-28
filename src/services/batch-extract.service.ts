import ApiClient, { ApiDocument } from "../lib/api-client";
import { GRAPHIFY_BATCH_ENABLED } from "../config";
import { BATCH_MAX_DOCUMENTS, BATCH_MAX_REQUESTS, MAX_MENTIONS_PER_DOCUMENT } from "../constants/thresholds.constants";
import { LlmBatch, LlmUsage, addUsage, emptyUsage, noteOpenAiFailure, openAiSkipReason, requestBody, usageParts } from "../lib/llm";
import BatchRepo, { QueuedItem } from "../repositories/batch.repository";
import EntityRepo from "../repositories/entity.repository";
import GraphDocumentRepo from "../repositories/graph-document.repository";
import CaseRebuildQueue from "../queues/case-rebuild.queue";
import logger from "../utils/logger";
import { DocumentResult, batchLine, collectResults, customId, isComplete } from "./batch-lines";
import { Chunk, ExtractedMention, checkMentions, extractionBatches, extractionCall } from "./entity-extract.service";
import EntityLinkSvc from "./entity-link.service";
import EntityResolveSvc, { newKeysOf } from "./entity-resolve.service";
import UsageLedger, { SavedSpend } from "./usage-ledger.service";
import IngestSvc, { revisionOf } from "./ingest.service";

/** Why a queued document is not read after all. Short codes only: notes never hold document text. */
type SkipReason = "gone" | "no-consent" | "archived" | "text-changed" | "already-read";

interface Wanted {
  apiDoc: ApiDocument;
  chunkBatches: Chunk[][];
}

/** OpenAI's terminal statuses. "expired" may still carry answers for part of the batch. */
const DONE_STATUSES = new Set(["completed", "expired"]);
const FAILED_STATUSES = new Set(["failed", "cancelled"]);

/**
 * The backfill's entity reading through the OpenAI Batch API: half price, answers within 24 hours.
 * A queued document is checked again both when it is sent and when its answers come back, as the
 * direct path checks it: it must still exist, be active, have the same text, and its owner must still
 * let the AI read their case. Answers go through the same quote check, name merging and linking as a
 * direct read. Billed tokens go to the API's LlmUsage marked `batch`, once per case.
 */
export default class BatchExtractSvc {
  /** Sends up to BATCH_MAX_DOCUMENTS waiting documents as one batch. Returns how many were sent. */
  static async submitPending(): Promise<number> {
    if (!GRAPHIFY_BATCH_ENABLED) return 0;
    // While OpenAI is out of credits (or its key is refused), the backfill waits rather than going to Bedrock:
    // it isn't urgent, and the Batch API is half price. Documents stay PENDING and go out once OpenAI answers again.
    const skip = await openAiSkipReason();
    if (skip) {
      logger.info("Graphify: backfill held while OpenAI is unavailable", { reason: skip });
      return 0;
    }
    const items = await BatchRepo.listPending(BATCH_MAX_DOCUMENTS);
    const lines: string[] = [];
    const sent: string[] = [];
    for (const item of items) {
      const wanted = await BatchExtractSvc.stillWanted(item);
      if (typeof wanted === "string") {
        await BatchRepo.settle(item.documentId, "SKIPPED", wanted);
        continue;
      }
      if (!wanted.chunkBatches.length) {
        // No text to read: nothing to find, and nothing to send.
        await GraphDocumentRepo.setEntitiesRevision(item.documentId, item.revision);
        await BatchRepo.settle(item.documentId, "DONE", "no-text");
        continue;
      }
      if (lines.length + wanted.chunkBatches.length > BATCH_MAX_REQUESTS && lines.length) break;
      wanted.chunkBatches.forEach((batch, i) => lines.push(batchLine(customId(item.documentId, i), requestBody(extractionCall(wanted.apiDoc.name, batch)))));
      sent.push(item.documentId);
    }
    if (!sent.length) return 0;
    let batchId: string;
    try {
      ({ batchId } = await LlmBatch.submit(lines.join("\n")));
    } catch (err) {
      await noteOpenAiFailure(err);
      throw err;
    }
    await BatchRepo.recordSubmitted(batchId, sent, lines.length);
    logger.info("Graphify: backfill batch sent", { openaiBatchId: batchId, documents: sent.length, requests: lines.length });
    return sent.length;
  }

  /** Checks every open batch; reads the ones OpenAI has finished. */
  static async pollOpen(): Promise<void> {
    for (const batch of await BatchRepo.listOpenBatches()) {
      try {
        await BatchExtractSvc.poll(batch);
      } catch (err) {
        logger.warn("Graphify: couldn't check a backfill batch", { err, openaiBatchId: batch.openaiBatchId });
      }
    }
  }

  private static async poll(batch: { id: string; openaiBatchId: string; openaiStatus: string | null }): Promise<void> {
    const job = await LlmBatch.retrieve(batch.openaiBatchId);
    if (!DONE_STATUSES.has(job.status) && !FAILED_STATUSES.has(job.status)) {
      if (job.status !== batch.openaiStatus) await BatchRepo.setOpenaiStatus(batch.id, job.status);
      return;
    }
    const items = await BatchRepo.listSubmitted(batch.id);
    let results = new Map<string, DocumentResult>();
    if (DONE_STATUSES.has(job.status)) {
      const [output, errors] = await Promise.all([
        job.outputFileId ? LlmBatch.fileText(job.outputFileId) : "",
        job.errorFileId ? LlmBatch.fileText(job.errorFileId) : "",
      ]);
      results = collectResults(output, errors);
    }

    const cases = new Map<string, { batchUsage: LlmUsage; resolveUsage: LlmUsage; read: number }>();
    const caseEntry = (caseId: string) => {
      let entry = cases.get(caseId);
      if (!entry) cases.set(caseId, (entry = { batchUsage: { ...emptyUsage(), batch: true }, resolveUsage: emptyUsage(), read: 0 }));
      return entry;
    };

    for (const item of items) {
      const result = results.get(item.documentId);
      // Billed whatever happens next.
      if (result?.usage.calls) {
        const entry = caseEntry(item.caseId);
        entry.batchUsage.model = result.usage.model;
        addUsage(entry.batchUsage, result.usage);
      }
      try {
        const outcome = await BatchExtractSvc.apply(item, result);
        if (outcome.read) {
          const entry = caseEntry(item.caseId);
          entry.read++;
          addUsage(entry.resolveUsage, outcome.resolveUsage);
        }
      } catch (err) {
        logger.warn("Graphify: couldn't save a backfill document's entities", { err, documentId: item.documentId });
        await BatchRepo.release(item, "save-failed");
      }
    }

    // Every case's spend is saved before any relinking, so a failure part way through loses none of it.
    const saved = new Map<string, { spend: SavedSpend; usage: LlmUsage }[]>();
    for (const [caseId, entry] of cases) {
      const spends: { spend: SavedSpend; usage: LlmUsage }[] = [];
      // One spend per model: a resolve call Bedrock answered is recorded apart from OpenAI's.
      for (const usage of [{ ...entry.batchUsage, purpose: "entities" as const }, { ...entry.resolveUsage, purpose: "entities" as const }].flatMap(usageParts)) {
        if (usage.calls) spends.push({ spend: await UsageLedger.record(caseId, undefined, usage), usage });
      }
      saved.set(caseId, spends);
    }
    for (const [caseId, entry] of cases) {
      if (entry.read) {
        await EntityLinkSvc.relinkCase(caseId);
        await CaseRebuildQueue.schedule(caseId);
      }
      const spends = saved.get(caseId) ?? [];
      for (const { spend, usage } of spends) await UsageLedger.send(spend, caseId, undefined, usage);
      if (entry.read && !spends.length) await IngestSvc.notify(caseId, undefined);
    }

    // The files hold client text: removed from OpenAI once read.
    for (const fileId of [job.inputFileId, job.outputFileId, job.errorFileId]) if (fileId) await LlmBatch.deleteFile(fileId);
    await BatchRepo.finishBatch(batch.id, FAILED_STATUSES.has(job.status) ? "FAILED" : "COMPLETED", job.status);
    logger.info("Graphify: backfill batch read", { openaiBatchId: batch.openaiBatchId, status: job.status, documents: items.length, cases: cases.size });
  }

  /** Saves one document's answers, or puts it back in the queue when some are missing. */
  private static async apply(item: QueuedItem, result: DocumentResult | undefined): Promise<{ read: boolean; resolveUsage: LlmUsage }> {
    const none = { read: false, resolveUsage: emptyUsage() };
    const wanted = await BatchExtractSvc.stillWanted(item);
    if (typeof wanted === "string") {
      await BatchRepo.settle(item.documentId, "SKIPPED", wanted);
      return none;
    }
    if (!isComplete(result, wanted.chunkBatches.length)) {
      await BatchRepo.release(item, "incomplete-answer");
      return none;
    }
    const mentions: ExtractedMention[] = [];
    wanted.chunkBatches.forEach((batch, i) => mentions.push(...checkMentions(result!.answers.get(i)!, batch)));
    const kept = mentions.slice(0, MAX_MENTIONS_PER_DOCUMENT);
    const keys = newKeysOf(kept);
    const known = await EntityRepo.listForCase(item.caseId);
    const resolved = await EntityResolveSvc.resolve(keys, known);
    await EntityRepo.saveDocumentMentions(item.caseId, item.documentId, kept, keys, resolved.decisions);
    await GraphDocumentRepo.setEntitiesRevision(item.documentId, item.revision);
    await BatchRepo.settle(item.documentId, "DONE");
    return { read: true, resolveUsage: resolved.usage };
  }

  /** The document as it is now, with the chunk batches luna reads, or why it shouldn't be read. */
  private static async stillWanted(item: QueuedItem): Promise<Wanted | SkipReason> {
    const apiDoc = await ApiClient.getDocument(item.documentId);
    if (!apiDoc) return "gone";
    if (apiDoc.aiAllowed !== true) return "no-consent";
    if (apiDoc.status !== "ACTIVE") return "archived";
    if (revisionOf(apiDoc) !== item.revision) return "text-changed";
    const existing = await GraphDocumentRepo.findById(item.documentId);
    if (!existing) return "gone";
    if (existing.entitiesRevision === item.revision) return "already-read";
    const chunks = await IngestSvc.readChunks(item.documentId);
    return { apiDoc, chunkBatches: extractionBatches(chunks) };
  }
}

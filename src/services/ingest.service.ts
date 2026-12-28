import ApiClient, { ApiDocument } from "../lib/api-client";
import { GRAPHIFY_BATCH_ENABLED, GRAPHIFY_LLM_ENABLED } from "../config";
import { CHUNK_PAGE_SIZE, MAX_EXTRACT_CHARS, MAX_TEXT_CHARS, NEAREST_CANDIDATES } from "../constants/thresholds.constants";
import { LlmUsage, emptyUsage, totalCalls } from "../lib/llm";
import EdgeRepo from "../repositories/edge.repository";
import EntityRepo from "../repositories/entity.repository";
import GraphDocumentRepo from "../repositories/graph-document.repository";
import ProcessedEventRepo from "../repositories/processed-event.repository";
import { GraphifyEvent } from "../validation/event.validation";
import { normalizeText, sha256Hex, simhash64, threadKeyOf } from "../utils/text-fingerprint";
import logger from "../utils/logger";
import EntityExtractSvc, { Chunk, limitChunks } from "./entity-extract.service";
import BatchRepo from "../repositories/batch.repository";
import EntityLinkSvc from "./entity-link.service";
import CaseRebuildQueue from "../queues/case-rebuild.queue";
import EntityResolveSvc, { newKeysOf } from "./entity-resolve.service";
import { Candidate, FREE_KINDS, computeFreeLinks } from "./free-links";
import UsageLedger from "./usage-ledger.service";

export type IngestOutcome = "duplicate-event" | "linked" | "unchanged" | "removed" | "archived" | "ignored" | "case-removed";

/** What entitiesRevision is compared with: the API's extractionRevision, or "" for a document that has none. */
export const revisionOf = (doc: ApiDocument) => doc.extractionRevision ?? "";

export { limitChunks };

export default class IngestSvc {
  /** Handles one event from graphify-events. Throws on a transient failure (API, database or OpenAI down),
   * so the message isn't acknowledged and SQS delivers it again. */
  static async handle(event: GraphifyEvent): Promise<IngestOutcome> {
    if (await ProcessedEventRepo.seen(event.eventId)) return "duplicate-event";
    const outcome = await IngestSvc.apply(event);
    await ProcessedEventRepo.record(event.eventId, event.type);
    return outcome;
  }

  private static async apply(event: GraphifyEvent): Promise<IngestOutcome> {
    switch (event.type) {
      case "document.ready":
        return IngestSvc.documentReady(event.documentId, { backfill: event.backfill === true });
      case "document.archived": {
        const doc = await GraphDocumentRepo.setStatus(event.documentId, "ARCHIVED");
        if (!doc) return "ignored";
        // Its mentions stay for a restore; the case's entity links are rebuilt without it.
        await EntityLinkSvc.relinkCase(doc.caseId);
        await CaseRebuildQueue.schedule(doc.caseId);
        await IngestSvc.notify(doc.caseId, event.documentId);
        return "archived";
      }
      case "document.deleted": {
        const doc = await GraphDocumentRepo.delete(event.documentId);
        if (!doc) return "ignored";
        await EntityLinkSvc.relinkCase(doc.caseId);
        await CaseRebuildQueue.schedule(doc.caseId);
        await IngestSvc.notify(doc.caseId, event.documentId);
        return "removed";
      }
      case "case.deleted":
        await CaseRebuildQueue.cancel(event.caseId);
        await GraphDocumentRepo.deleteCase(event.caseId);
        return "case-removed";
    }
  }

  /** Reads the document from the API as it is now, whatever the event said: a stale "ready" for a document
   * deleted since then finds nothing and removes graphify's copy. */
  static async documentReady(documentId: string, options: { backfill?: boolean } = {}): Promise<IngestOutcome> {
    const apiDoc = await ApiClient.getDocument(documentId);
    if (!apiDoc) {
      const removed = await GraphDocumentRepo.delete(documentId);
      if (!removed) return "ignored";
      await EntityLinkSvc.relinkCase(removed.caseId);
      await CaseRebuildQueue.schedule(removed.caseId);
      await IngestSvc.notify(removed.caseId, documentId);
      return "removed";
    }

    const existing = await GraphDocumentRepo.findById(documentId);
    const revision = revisionOf(apiDoc);
    const aiAllowed = apiDoc.aiAllowed === true;
    // luna reads an active document once per text revision, and only while its owner lets the AI read their case.
    const mustExtract = GRAPHIFY_LLM_ENABLED && aiAllowed && apiDoc.status === "ACTIVE" && existing?.entitiesRevision !== revision;
    // Mentions from older text, or from before the owner withdrew AI consent, are removed.
    const mustClear = !mustExtract && !!existing?.entitiesRevision && (!aiAllowed || existing.entitiesRevision !== revision);
    // Same text, same status, entities in step: nothing to do. A restored document is linked again,
    // since documents may have arrived while it was archived.
    const sameRevision = !!existing?.processedAt && !!apiDoc.extractionRevision && existing.extractionRevision === apiDoc.extractionRevision;
    if (sameRevision && existing.status === apiDoc.status && !mustExtract && !mustClear) return "unchanged";

    const chunks = await IngestSvc.readChunks(documentId);
    const text = chunks.map((c) => c.text).join("\n");
    const normalized = normalizeText(text);
    const contentHash = normalized ? sha256Hex(normalized) : null;
    const simhash = simhash64(normalized);
    const threadKey = threadKeyOf(text);

    await GraphDocumentRepo.upsert({
      id: apiDoc.id, caseId: apiDoc.caseId, tenantCode: apiDoc.tenantCode, name: apiDoc.name, mimeType: apiDoc.mimeType,
      extractionRevision: apiDoc.extractionRevision, contentHash, simhash, centroid: apiDoc.centroid, status: apiDoc.status, threadKey,
    });

    const links = await IngestSvc.freeLinksFor(apiDoc, contentHash, simhash, threadKey);
    await EdgeRepo.replaceForDocument(apiDoc.caseId, apiDoc.id, FREE_KINDS, links);

    let usage: LlmUsage | undefined;
    // The backfill's documents are read through the Batch API at half price (services/batch-extract.service.ts);
    // their free links are made now, their entity links when the batch comes back.
    const queued = mustExtract && options.backfill === true && GRAPHIFY_BATCH_ENABLED;
    if (queued) await BatchRepo.enqueue(documentId, apiDoc.caseId, revision);
    else if (mustExtract) {
      usage = { ...emptyUsage(), purpose: "entities" };
      try {
        await IngestSvc.extractEntities(apiDoc, chunks, usage);
      } catch (err) {
        // Calls made before the failure are billed all the same, and the retried event reads the document again.
        if (usage.calls) await UsageLedger.report(apiDoc.caseId, documentId, usage, apiDoc.tenantCode);
        throw err;
      }
    }
    else if (mustClear) {
      await EntityRepo.deleteDocumentMentions(documentId);
      await GraphDocumentRepo.clearGroupLabel(documentId);
      await GraphDocumentRepo.setEntitiesRevision(documentId, null);
    }
    const entityLinks = await EntityLinkSvc.relinkCase(apiDoc.caseId);
    // Groups and ranks are redone once uploads go quiet, not per document.
    await CaseRebuildQueue.schedule(apiDoc.caseId);

    logger.info("Graphify: document linked", {
      documentId, caseId: apiDoc.caseId, freeLinks: links.length, entityLinks, llmCalls: totalCalls(usage), queuedForBatch: queued,
    });
    await IngestSvc.notify(apiDoc.caseId, documentId, usage, apiDoc.tenantCode);
    return "linked";
  }

  /** Extract with luna, resolve against the case's entities (luna again only for close calls), save the mentions.
   * Every call's tokens are added to `usage` as it returns, so a failure part way keeps what was already spent. */
  private static async extractEntities(apiDoc: ApiDocument, chunks: Chunk[], usage: LlmUsage): Promise<void> {
    const { mentions } = await EntityExtractSvc.extract(apiDoc.name, limitChunks(chunks, MAX_EXTRACT_CHARS), usage);
    const keys = newKeysOf(mentions);
    const known = await EntityRepo.listForCase(apiDoc.caseId);
    const resolved = await EntityResolveSvc.resolve(keys, known, usage);
    await EntityRepo.saveDocumentMentions(apiDoc.caseId, apiDoc.id, mentions, keys, resolved.decisions);
    await GraphDocumentRepo.setEntitiesRevision(apiDoc.id, revisionOf(apiDoc));
  }

  private static async freeLinksFor(apiDoc: ApiDocument, contentHash: string | null, simhash: bigint | null, threadKey: string | null) {
    if (apiDoc.status !== "ACTIVE") return [];
    const others = await GraphDocumentRepo.listFingerprints(apiDoc.caseId, apiDoc.id);
    const nearest = apiDoc.centroid
      ? await GraphDocumentRepo.nearestByCentroid(apiDoc.caseId, apiDoc.id, apiDoc.centroid, NEAREST_CANDIDATES)
      : [];
    const similarity = new Map(nearest.map((n) => [n.id, n.similarity]));
    const candidates: Candidate[] = others.map((o) => ({ ...o, similarity: similarity.get(o.id) }));
    return computeFreeLinks({ id: apiDoc.id, name: apiDoc.name, contentHash, simhash, threadKey }, candidates);
  }

  /** The document's chunks in order, up to MAX_TEXT_CHARS of text. */
  static async readChunks(documentId: string): Promise<Chunk[]> {
    const chunks: Chunk[] = [];
    let chars = 0;
    let after = -1;
    for (;;) {
      const page = await ApiClient.getChunks(documentId, after, CHUNK_PAGE_SIZE);
      if (!page) break;
      for (const chunk of page.chunks) {
        chunks.push(chunk);
        chars += chunk.text.length + 1;
        if (chars >= MAX_TEXT_CHARS) return limitChunks(chunks, MAX_TEXT_CHARS);
      }
      if (page.nextAfter === null) break;
      after = page.nextAfter;
    }
    return chunks;
  }

  /** Best effort: a failed callback only delays the client's view until its next fetch. When it carries luna's
   * token counts for the API's LlmUsage, they are saved first (UsageLedger) and sent again until the API has them. */
  static async notify(caseId: string, documentId: string | undefined, usage?: LlmUsage, tenantCode?: string | null): Promise<void> {
    if (usage?.calls) {
      await UsageLedger.report(caseId, documentId, usage, tenantCode);
      return;
    }
    await ApiClient.graphUpdated(caseId, documentId).catch((err) => logger.warn("Graphify: callback to the API failed", { err, caseId, documentId }));
  }
}

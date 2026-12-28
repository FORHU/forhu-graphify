import { expect } from "chai";
import ApiClient, { ApiDocument } from "../src/lib/api-client";
import EdgeRepo from "../src/repositories/edge.repository";
import GraphDocumentRepo from "../src/repositories/graph-document.repository";
import ProcessedEventRepo from "../src/repositories/processed-event.repository";
import IngestSvc from "../src/services/ingest.service";
import EntityLinkSvc from "../src/services/entity-link.service";
import EntityRepo from "../src/repositories/entity.repository";
import Llm from "../src/lib/llm";
import CaseRebuildQueue from "../src/queues/case-rebuild.queue";
import { restoreAll, stub } from "./support/stub";
import { stubUsageReports } from "./support/usage";

const TEXT = "The tenant shall pay rent to the landlord on the first day of each month.";
const apiDoc = (over: Partial<ApiDocument> = {}): ApiDocument => ({
  id: "d2", caseId: "c1", tenantCode: "UK", name: "Lease.pdf", mimeType: "application/pdf",
  extractionRevision: "r1", status: "ACTIVE", centroid: [0.1, 0.2], aiAllowed: false, ...over,
});

function stubStore(existing: unknown = null) {
  stub(ProcessedEventRepo, "seen", async () => false);
  const recorded = stub(ProcessedEventRepo, "record", async () => undefined);
  stub(GraphDocumentRepo, "findById", async () => existing);
  const upserts = stub(GraphDocumentRepo, "upsert", async () => undefined);
  stub(GraphDocumentRepo, "listFingerprints", async () => [{ id: "d1", name: "Copy.pdf", contentHash: null, simhash: null }]);
  stub(GraphDocumentRepo, "nearestByCentroid", async () => []);
  const replaced = stub(EdgeRepo, "replaceForDocument", async () => undefined);
  const notified = stub(ApiClient, "graphUpdated", async () => undefined);
  stub(ApiClient, "getChunks", async () => ({ chunks: [{ index: 0, page: 1, text: TEXT }], nextAfter: null }));
  const relinked = stub(EntityLinkSvc, "relinkCase", async () => 0);
  const scheduled = stub(CaseRebuildQueue, "schedule", async () => undefined);
  stub(CaseRebuildQueue, "cancel", async () => undefined);
  const revisions = stub(GraphDocumentRepo, "setEntitiesRevision", async () => undefined);
  const cleared = stub(EntityRepo, "deleteDocumentMentions", async () => undefined);
  const labelCleared = stub(GraphDocumentRepo, "clearGroupLabel", async () => undefined);
  const saved = stub(EntityRepo, "saveDocumentMentions", async () => undefined);
  stub(EntityRepo, "listForCase", async () => []);
  const llm = stub(Llm, "structured", async () => {
    throw new Error("unexpected LLM call");
  });
  const reports = stubUsageReports();
  return { recorded, upserts, replaced, notified, relinked, revisions, cleared, labelCleared, saved, llm, scheduled, reports };
}

const ready = { type: "document.ready" as const, eventId: "e1", documentId: "d2", caseId: "c1" };

describe("ingest", () => {
  afterEach(restoreAll);

  it("skips an event it has already handled", async () => {
    stub(ProcessedEventRepo, "seen", async () => true);
    const fetched = stub(ApiClient, "getDocument", async () => apiDoc());
    expect(await IngestSvc.handle(ready)).to.equal("duplicate-event");
    expect(fetched.calls).to.have.length(0);
  });

  it("fingerprints a ready document, links it and tells the API", async () => {
    const s = stubStore();
    stub(ApiClient, "getDocument", async () => apiDoc());
    expect(await IngestSvc.handle(ready)).to.equal("linked");
    const saved = s.upserts.calls[0][0] as { contentHash: string; simhash: bigint };
    expect(saved.contentHash).to.match(/^[0-9a-f]{64}$/);
    expect(typeof saved.simhash).to.equal("bigint");
    expect(s.replaced.calls[0].slice(0, 3)).to.deep.equal(["c1", "d2", ["DUPLICATE", "VERSION_OF", "SIMILAR_CONTENT", "SAME_THREAD"]]);
    expect(s.notified.calls[0]).to.deep.equal(["c1", "d2"]);
    expect(s.recorded.calls[0]).to.deep.equal(["e1", "document.ready"]);
  });

  it("links an exact copy as a duplicate", async () => {
    const s = stubStore();
    stub(ApiClient, "getDocument", async () => apiDoc());
    const hashOfText = (await import("../src/utils/text-fingerprint")).sha256Hex(
      (await import("../src/utils/text-fingerprint")).normalizeText(TEXT),
    );
    stub(GraphDocumentRepo, "listFingerprints", async () => [{ id: "d1", name: "Other.pdf", contentHash: hashOfText, simhash: null }]);
    await IngestSvc.handle(ready);
    const links = s.replaced.calls[0][3] as { kind: string; sourceDocId: string }[];
    expect(links).to.have.length(1);
    expect(links[0]).to.include({ kind: "DUPLICATE", sourceDocId: "d1" });
  });

  it("does nothing for a document whose text and status haven't changed", async () => {
    const s = stubStore({ extractionRevision: "r1", processedAt: new Date(), status: "ACTIVE" });
    stub(ApiClient, "getDocument", async () => apiDoc());
    expect(await IngestSvc.handle(ready)).to.equal("unchanged");
    expect(s.upserts.calls).to.have.length(0);
  });

  it("links a restored document again", async () => {
    const s = stubStore({ extractionRevision: "r1", processedAt: new Date(), status: "ARCHIVED" });
    stub(ApiClient, "getDocument", async () => apiDoc());
    expect(await IngestSvc.handle(ready)).to.equal("linked");
    expect(s.replaced.calls).to.have.length(1);
  });

  it("gives an archived document no links", async () => {
    const s = stubStore();
    stub(ApiClient, "getDocument", async () => apiDoc({ status: "ARCHIVED" }));
    await IngestSvc.handle(ready);
    expect(s.replaced.calls[0][3]).to.deep.equal([]);
  });

  it("removes graphify's copy when the API no longer has the document", async () => {
    const s = stubStore();
    stub(ApiClient, "getDocument", async () => null);
    const deleted = stub(GraphDocumentRepo, "delete", async () => ({ caseId: "c1" }));
    expect(await IngestSvc.handle(ready)).to.equal("removed");
    expect(deleted.calls[0]).to.deep.equal(["d2"]);
    expect(s.notified.calls).to.have.length(1);
  });

  it("still succeeds when the callback fails", async () => {
    stubStore();
    stub(ApiClient, "getDocument", async () => apiDoc());
    stub(ApiClient, "graphUpdated", async () => {
      throw new Error("API down");
    });
    expect(await IngestSvc.handle(ready)).to.equal("linked");
  });

  it("does not record the event when the API can't be reached, so SQS retries it", async () => {
    const s = stubStore();
    stub(ApiClient, "getDocument", async () => {
      throw new Error("ECONNREFUSED");
    });
    let failed = false;
    await IngestSvc.handle(ready).catch(() => (failed = true));
    expect(failed).to.equal(true);
    expect(s.recorded.calls).to.have.length(0);
  });

  it("archives, deletes and removes a whole case", async () => {
    stubStore();
    stub(GraphDocumentRepo, "setStatus", async () => ({ caseId: "c1" }));
    stub(GraphDocumentRepo, "delete", async () => null);
    const caseRemoved = stub(GraphDocumentRepo, "deleteCase", async () => undefined);
    expect(await IngestSvc.handle({ ...ready, type: "document.archived" })).to.equal("archived");
    expect(await IngestSvc.handle({ ...ready, type: "document.deleted" })).to.equal("ignored");
    expect(await IngestSvc.handle({ type: "case.deleted", eventId: "e9", caseId: "c1" })).to.equal("case-removed");
    expect(caseRemoved.calls[0]).to.deep.equal(["c1"]);
  });

  describe("entities (Phase 2)", () => {
    const usage = { model: "gpt-5.6-luna", calls: 1, inputTokens: 900, outputTokens: 120, cachedInputTokens: 0 };
    const extraction = {
      mentions: [
        { type: "PERSON", text: "the landlord", value: null, role: null, chunk: 0, quote: "pay rent to the landlord" },
        { type: "DATE", text: "first day", value: "2026-03-01", role: null, chunk: 0, quote: "made up quote" },
      ],
    };

    it("has luna read a document its owner lets the AI read, saves the mentions and reports the tokens", async () => {
      const s = stubStore();
      stub(ApiClient, "getDocument", async () => apiDoc({ aiAllowed: true }));
      const llm = stub(Llm, "structured", async () => ({ parsed: extraction, usage }));
      expect(await IngestSvc.handle(ready)).to.equal("linked");
      expect(llm.calls).to.have.length(1);
      const mentions = s.saved.calls[0][2] as { type: string; quote: string }[];
      // The made-up quote isn't in the text, so that mention is dropped.
      expect(mentions.map((m) => m.type)).to.deep.equal(["PERSON"]);
      expect(s.revisions.calls[0]).to.deep.equal(["d2", "r1"]);
      expect(s.relinked.calls[0]).to.deep.equal(["c1"]);
      expect(s.notified.calls[0][2]).to.include({ calls: 1, inputTokens: 900, outputTokens: 120, purpose: "entities" });
      expect(s.scheduled.calls[0]).to.deep.equal(["c1"]);
    });

    it("saves the document's tokens and sends them with its tenant and an id the API can recognise on a resend", async () => {
      const s = stubStore();
      stub(ApiClient, "getDocument", async () => apiDoc({ aiAllowed: true }));
      stub(Llm, "structured", async () => ({ parsed: extraction, usage }));
      await IngestSvc.handle(ready);
      expect(s.reports.created.calls[0].slice(0, 2)).to.deep.equal(["c1", "d2"]);
      expect(s.reports.created.calls[0][2]).to.equal("UK");
      expect(s.reports.created.calls[0][3]).to.include({ calls: 1, inputTokens: 900, purpose: "entities" });
      expect(s.notified.calls[0][3]).to.deep.equal({ usageId: "u1", tenantCode: "UK" });
      expect(s.reports.tenantLookups.calls).to.have.length(0);
      expect(s.reports.sent.calls[0][0]).to.equal("u1");
    });

    it("keeps the tokens for a resend when the callback fails", async () => {
      const s = stubStore();
      stub(ApiClient, "getDocument", async () => apiDoc({ aiAllowed: true }));
      stub(Llm, "structured", async () => ({ parsed: extraction, usage }));
      stub(ApiClient, "graphUpdated", async () => {
        throw new Error("API down");
      });
      expect(await IngestSvc.handle(ready)).to.equal("linked");
      expect(s.reports.sent.calls).to.have.length(0);
      expect(s.reports.failed.calls[0][0]).to.equal("u1");
    });

    it("still reports the tokens luna was paid for when saving the document's entities fails", async () => {
      const s = stubStore();
      stub(ApiClient, "getDocument", async () => apiDoc({ aiAllowed: true }));
      stub(Llm, "structured", async () => ({ parsed: extraction, usage }));
      stub(EntityRepo, "saveDocumentMentions", async () => {
        throw new Error("database down");
      });
      let failed = false;
      await IngestSvc.handle(ready).catch(() => (failed = true));
      expect(failed).to.equal(true);
      // The event isn't recorded, so SQS delivers it again; the tokens spent this time are in the ledger.
      expect(s.recorded.calls).to.have.length(0);
      expect(s.reports.created.calls[0][3]).to.include({ calls: 1, inputTokens: 900, outputTokens: 120, purpose: "entities" });
    });

    it("doesn't call luna without AI consent, and removes mentions made before it was withdrawn", async () => {
      const s = stubStore({ extractionRevision: "r1", entitiesRevision: "r1", processedAt: new Date(), status: "ACTIVE" });
      stub(ApiClient, "getDocument", async () => apiDoc({ aiAllowed: false }));
      expect(await IngestSvc.handle(ready)).to.equal("linked");
      expect(s.llm.calls).to.have.length(0);
      expect(s.cleared.calls[0]).to.deep.equal(["d2"]);
      expect(s.revisions.calls[0]).to.deep.equal(["d2", null]);
      // Its group's label may use the names just removed.
      expect(s.labelCleared.calls[0]).to.deep.equal(["d2"]);
      expect(s.notified.calls[0][2]).to.equal(undefined);
    });

    it("doesn't read a document twice for the same text", async () => {
      const s = stubStore({ extractionRevision: "r1", entitiesRevision: "r1", processedAt: new Date(), status: "ACTIVE" });
      stub(ApiClient, "getDocument", async () => apiDoc({ aiAllowed: true }));
      expect(await IngestSvc.handle(ready)).to.equal("unchanged");
      expect(s.llm.calls).to.have.length(0);
    });

    it("reads it again when the text changed", async () => {
      stubStore({ extractionRevision: "r1", entitiesRevision: "r1", processedAt: new Date(), status: "ACTIVE" });
      stub(ApiClient, "getDocument", async () => apiDoc({ aiAllowed: true, extractionRevision: "r2" }));
      const llm = stub(Llm, "structured", async () => ({ parsed: { mentions: [] }, usage }));
      await IngestSvc.handle(ready);
      expect(llm.calls).to.have.length(1);
    });

    it("doesn't read an archived document", async () => {
      const s = stubStore();
      stub(ApiClient, "getDocument", async () => apiDoc({ aiAllowed: true, status: "ARCHIVED" }));
      await IngestSvc.handle(ready);
      expect(s.llm.calls).to.have.length(0);
    });

    it("leaves the event unrecorded when OpenAI fails, so SQS retries it", async () => {
      const s = stubStore();
      stub(ApiClient, "getDocument", async () => apiDoc({ aiAllowed: true }));
      stub(Llm, "structured", async () => {
        throw new Error("rate limited");
      });
      let failed = false;
      await IngestSvc.handle(ready).catch(() => (failed = true));
      expect(failed).to.equal(true);
      expect(s.recorded.calls).to.have.length(0);
    });

    it("rebuilds the case's entity links when a document is archived or deleted", async () => {
      const s = stubStore();
      stub(GraphDocumentRepo, "setStatus", async () => ({ caseId: "c1" }));
      stub(GraphDocumentRepo, "delete", async () => ({ caseId: "c1" }));
      await IngestSvc.handle({ ...ready, type: "document.archived" });
      await IngestSvc.handle({ ...ready, eventId: "e2", type: "document.deleted" });
      expect(s.relinked.calls).to.deep.equal([["c1"], ["c1"]]);
      expect(s.scheduled.calls).to.deep.equal([["c1"], ["c1"]]);
    });
  });
});

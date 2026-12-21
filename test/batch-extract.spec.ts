import { expect } from "chai";
import ApiClient, { ApiDocument } from "../src/lib/api-client";
import Llm, { LlmBatch } from "../src/lib/llm";
import BatchRepo, { QueuedItem } from "../src/repositories/batch.repository";
import EdgeRepo from "../src/repositories/edge.repository";
import EntityRepo from "../src/repositories/entity.repository";
import GraphDocumentRepo from "../src/repositories/graph-document.repository";
import ProcessedEventRepo from "../src/repositories/processed-event.repository";
import CaseRebuildQueue from "../src/queues/case-rebuild.queue";
import { shouldSubmit } from "../src/queues/batch-extract.queue";
import BatchExtractSvc from "../src/services/batch-extract.service";
import { batchLine, collectResults, customId, isComplete, outputText, parseCustomId } from "../src/services/batch-lines";
import EntityLinkSvc from "../src/services/entity-link.service";
import IngestSvc from "../src/services/ingest.service";
import { BATCH_GATHER_MS, BATCH_MAX_DOCUMENTS } from "../src/constants/thresholds.constants";
import { restoreAll, stub } from "./support/stub";
import { stubUsageReports } from "./support/usage";

const TEXT = "Invoice INV-4471 from Acme Ltd to Maria Reyes for GBP 1,200.00.";
const apiDoc = (over: Partial<ApiDocument> = {}): ApiDocument => ({
  id: "d1", caseId: "c1", tenantCode: "UK", name: "Invoice.pdf", mimeType: "application/pdf",
  extractionRevision: "r1", status: "ACTIVE", centroid: null, aiAllowed: true, ...over,
});
const item = (over: Partial<QueuedItem> = {}): QueuedItem => ({ documentId: "d1", caseId: "c1", revision: "r1", attempts: 1, ...over });

const answer = { mentions: [{ type: "PERSON", text: "Maria Reyes", value: null, role: null, chunk: 0, quote: "to Maria Reyes for" }] };
function outputLine(id: string, body: object | null, status = 200) {
  return JSON.stringify({ id: "r", custom_id: id, response: body ? { status_code: status, body } : null, error: body ? null : { code: "x" } });
}
const responseBody = (json: unknown) => ({
  model: "gpt-5.6-luna-2026-09-01",
  status: "completed",
  output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: JSON.stringify(json) }] }],
  usage: { input_tokens: 1000, output_tokens: 200, input_tokens_details: { cached_tokens: 100 } },
});

describe("backfill batch lines", () => {
  it("names each request by document and chunk batch, and reads the name back", () => {
    expect(parseCustomId(customId("doc-1", 3))).to.deep.equal({ documentId: "doc-1", batchIndex: 3 });
    expect(parseCustomId("nothing")).to.equal(null);
    const line = JSON.parse(batchLine("d1~0", { model: "m" }));
    expect(line).to.deep.equal({ custom_id: "d1~0", method: "POST", url: "/v1/responses", body: { model: "m" } });
  });

  it("takes the answer from the message, not the reasoning", () => {
    expect(outputText(responseBody({ a: 1 }))).to.equal('{"a":1}');
    expect(outputText({ output: [] })).to.equal(null);
  });

  it("collects answers and billed tokens per document, failures as missing answers", () => {
    const output = [outputLine("d1~0", responseBody(answer)), outputLine("d1~1", responseBody({ wrong: true })), outputLine("d2~0", null)].join("\n");
    const results = collectResults(output, "");
    const d1 = results.get("d1")!;
    expect(d1.answers.get(0)?.mentions).to.have.length(1);
    expect(d1.answers.get(1)).to.equal(null);
    expect(d1.usage).to.include({ calls: 2, inputTokens: 2000, outputTokens: 400, cachedInputTokens: 200, batch: true, model: "gpt-5.6-luna-2026-09-01" });
    expect(isComplete(d1, 1)).to.equal(true);
    expect(isComplete(d1, 2)).to.equal(false);
    expect(results.get("d2")!.usage.calls).to.equal(0);
  });

  it("sends a batch once it is full or its oldest document has waited long enough", () => {
    const now = Date.now();
    expect(shouldSubmit({ count: 0, oldest: null }, now)).to.equal(false);
    expect(shouldSubmit({ count: 3, oldest: new Date(now - 1000) }, now)).to.equal(false);
    expect(shouldSubmit({ count: 3, oldest: new Date(now - BATCH_GATHER_MS) }, now)).to.equal(true);
    expect(shouldSubmit({ count: BATCH_MAX_DOCUMENTS, oldest: new Date(now) }, now)).to.equal(true);
  });
});

describe("backfill through the Batch API", () => {
  afterEach(restoreAll);

  function stubCommon(doc: ApiDocument | null = apiDoc(), entitiesRevision: string | null = null) {
    stub(ApiClient, "getDocument", async () => doc);
    stub(ApiClient, "getChunks", async () => ({ chunks: [{ index: 0, page: 1, text: TEXT }], nextAfter: null }));
    stub(GraphDocumentRepo, "findById", async () => (doc ? { id: doc.id, entitiesRevision } : null));
    const llm = stub(Llm, "structured", async () => {
      throw new Error("unexpected direct LLM call");
    });
    return { llm };
  }

  it("queues a backfill document for a batch instead of calling luna directly, and still makes its free links", async () => {
    const { llm } = stubCommon();
    stub(ProcessedEventRepo, "seen", async () => false);
    stub(ProcessedEventRepo, "record", async () => undefined);
    stub(GraphDocumentRepo, "upsert", async () => undefined);
    stub(GraphDocumentRepo, "listFingerprints", async () => []);
    const replaced = stub(EdgeRepo, "replaceForDocument", async () => undefined);
    stub(EntityLinkSvc, "relinkCase", async () => 0);
    stub(CaseRebuildQueue, "schedule", async () => undefined);
    const notified = stub(ApiClient, "graphUpdated", async () => undefined);
    const queued = stub(BatchRepo, "enqueue", async () => undefined);

    const outcome = await IngestSvc.handle({ type: "document.ready", eventId: "e1", documentId: "d1", caseId: "c1", backfill: true });
    expect(outcome).to.equal("linked");
    expect(queued.calls).to.deep.equal([["d1", "c1", "r1"]]);
    expect(replaced.calls).to.have.length(1);
    expect(llm.calls).to.have.length(0);
    expect(notified.calls[0]).to.deep.equal(["c1", "d1"]);
  });

  it("sends waiting documents in one batch, skipping one whose owner withdrew AI consent", async () => {
    stub(BatchRepo, "listPending", async () => [item(), item({ documentId: "d2" })]);
    stub(ApiClient, "getDocument", async (id: string) => apiDoc({ id, aiAllowed: id === "d1" }));
    stub(ApiClient, "getChunks", async () => ({ chunks: [{ index: 0, page: 1, text: TEXT }], nextAfter: null }));
    stub(GraphDocumentRepo, "findById", async (id: string) => ({ id, entitiesRevision: null }));
    const settled = stub(BatchRepo, "settle", async () => undefined);
    const submitted = stub(LlmBatch, "submit", async () => ({ batchId: "batch_1", inputFileId: "file_in" }));
    const recorded = stub(BatchRepo, "recordSubmitted", async () => "b1");

    expect(await BatchExtractSvc.submitPending()).to.equal(1);
    expect(settled.calls).to.deep.equal([["d2", "SKIPPED", "no-consent"]]);
    const lines = (submitted.calls[0][0] as string).split("\n").map((l) => JSON.parse(l));
    expect(lines).to.have.length(1);
    expect(lines[0].custom_id).to.equal("d1~0");
    expect(lines[0].body).to.include({ store: false });
    expect(lines[0].body.text.format.type).to.equal("json_schema");
    expect(recorded.calls[0]).to.deep.equal(["batch_1", ["d1"], 1]);
  });

  function stubFinishedBatch(status: string, output: string) {
    stub(BatchRepo, "listOpenBatches", async () => [{ id: "b1", openaiBatchId: "batch_1", openaiStatus: "in_progress" }]);
    stub(LlmBatch, "retrieve", async () => ({ id: "batch_1", status, outputFileId: output ? "file_out" : null, errorFileId: null, inputFileId: "file_in" }));
    stub(LlmBatch, "fileText", async () => output);
    const deleted = stub(LlmBatch, "deleteFile", async () => undefined);
    const finished = stub(BatchRepo, "finishBatch", async () => undefined);
    stub(BatchRepo, "listSubmitted", async () => [item()]);
    const settled = stub(BatchRepo, "settle", async () => undefined);
    const released = stub(BatchRepo, "release", async () => undefined);
    const saved = stub(EntityRepo, "saveDocumentMentions", async () => undefined);
    stub(EntityRepo, "listForCase", async () => []);
    const revisions = stub(GraphDocumentRepo, "setEntitiesRevision", async () => undefined);
    const relinked = stub(EntityLinkSvc, "relinkCase", async () => 1);
    const scheduled = stub(CaseRebuildQueue, "schedule", async () => undefined);
    const notified = stub(ApiClient, "graphUpdated", async () => undefined);
    const reports = stubUsageReports();
    return { deleted, finished, settled, released, saved, revisions, relinked, scheduled, notified, reports };
  }

  it("saves a finished batch's checked mentions, relinks the case, reports the tokens as batch usage and deletes the files", async () => {
    stubCommon();
    const s = stubFinishedBatch("completed", outputLine("d1~0", responseBody(answer)));
    await BatchExtractSvc.pollOpen();

    const mentions = s.saved.calls[0][2] as { text: string }[];
    expect(mentions.map((m) => m.text)).to.deep.equal(["Maria Reyes"]);
    expect(s.revisions.calls).to.deep.equal([["d1", "r1"]]);
    expect(s.settled.calls).to.deep.equal([["d1", "DONE"]]);
    expect(s.relinked.calls).to.deep.equal([["c1"]]);
    expect(s.scheduled.calls[0][0]).to.equal("c1");
    const usage = s.notified.calls[0][2] as Record<string, unknown>;
    expect(s.notified.calls[0][0]).to.equal("c1");
    expect(usage).to.include({ batch: true, purpose: "entities", calls: 1, inputTokens: 1000 });
    expect(s.deleted.calls.map((c) => c[0])).to.deep.equal(["file_in", "file_out"]);
    expect(s.finished.calls[0]).to.deep.equal(["b1", "COMPLETED", "completed"]);
  });

  it("saves the batch's tokens before relinking, so a relink failure doesn't lose them", async () => {
    stubCommon();
    const s = stubFinishedBatch("completed", outputLine("d1~0", responseBody(answer)));
    stub(EntityLinkSvc, "relinkCase", async () => {
      throw new Error("database down");
    });
    await BatchExtractSvc.pollOpen();
    expect(s.reports.created.calls[0][2]).to.equal("PH");
    expect(s.reports.created.calls[0][3]).to.include({ batch: true, purpose: "entities", inputTokens: 1000 });
    // Not sent yet: the worker's usage loop sends it within a minute.
    expect(s.notified.calls).to.have.length(0);
  });

  it("puts a document back in the queue when part of its answer is missing", async () => {
    stubCommon();
    const s = stubFinishedBatch("completed", outputLine("d1~0", null));
    await BatchExtractSvc.pollOpen();
    expect(s.released.calls[0][1]).to.equal("incomplete-answer");
    expect(s.saved.calls).to.have.length(0);
    expect(s.relinked.calls).to.have.length(0);
  });

  it("drops the answer when the owner withdrew AI consent while the batch ran, but still reports what was billed", async () => {
    stubCommon(apiDoc({ aiAllowed: false }));
    const s = stubFinishedBatch("completed", outputLine("d1~0", responseBody(answer)));
    await BatchExtractSvc.pollOpen();
    expect(s.settled.calls).to.deep.equal([["d1", "SKIPPED", "no-consent"]]);
    expect(s.saved.calls).to.have.length(0);
    expect((s.notified.calls[0][2] as { batch: boolean }).batch).to.equal(true);
  });

  it("queues every document again when OpenAI failed the batch", async () => {
    stubCommon();
    const s = stubFinishedBatch("failed", "");
    await BatchExtractSvc.pollOpen();
    expect(s.released.calls).to.have.length(1);
    expect(s.finished.calls[0]).to.deep.equal(["b1", "FAILED", "failed"]);
  });

  it("leaves a batch that is still running alone", async () => {
    stub(BatchRepo, "listOpenBatches", async () => [{ id: "b1", openaiBatchId: "batch_1", openaiStatus: "validating" }]);
    stub(LlmBatch, "retrieve", async () => ({ id: "batch_1", status: "in_progress", outputFileId: null, errorFileId: null, inputFileId: "file_in" }));
    const status = stub(BatchRepo, "setOpenaiStatus", async () => undefined);
    const listed = stub(BatchRepo, "listSubmitted", async () => []);
    await BatchExtractSvc.pollOpen();
    expect(status.calls).to.deep.equal([["b1", "in_progress"]]);
    expect(listed.calls).to.have.length(0);
  });
});

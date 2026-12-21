import { expect } from "chai";
import ApiClient, { ApiError } from "../src/lib/api-client";
import UsageReportRepo, { UsageReportRow } from "../src/repositories/usage-report.repository";
import UsageLedger, { backoffMs } from "../src/services/usage-ledger.service";
import { SIGNATURE_HEADER, verifySignature } from "../src/utils/hmac";
import { USAGE_KEEP_SENT_MS, USAGE_MAX_BACKOFF_MS } from "../src/constants/thresholds.constants";
import { restoreAll, stub } from "./support/stub";
import { stubUsageReports } from "./support/usage";

const usage = { model: "gpt-5.6-luna", calls: 2, inputTokens: 1800, outputTokens: 240, cachedInputTokens: 0, purpose: "entities" as const };
const row = (over: Partial<UsageReportRow> = {}): UsageReportRow => ({ id: "u9", caseId: "c1", documentId: "d1", attempts: 1, usage, ...over });

describe("LLM usage ledger", () => {
  afterEach(restoreAll);

  it("saves a spend, sends it with its id, and marks it sent", async () => {
    const r = stubUsageReports();
    const notified = stub(ApiClient, "graphUpdated", async () => undefined);
    expect(await UsageLedger.report("c1", "d1", usage)).to.equal(true);
    expect(r.created.calls[0]).to.deep.equal(["c1", "d1", usage]);
    expect(notified.calls[0]).to.deep.equal(["c1", "d1", usage, "u1"]);
    expect(r.sent.calls[0][0]).to.equal("u1");
    expect(r.failed.calls).to.have.length(0);
  });

  it("keeps a spend whose callback failed, to try again in a minute", async () => {
    const r = stubUsageReports();
    stub(ApiClient, "graphUpdated", async () => {
      throw new ApiError("ilovelawyer-api answered 503", 503);
    });
    const before = Date.now();
    expect(await UsageLedger.report("c1", undefined, usage)).to.equal(false);
    expect(r.sent.calls).to.have.length(0);
    const [id, nextAttemptAt, reason] = r.failed.calls[0] as [string, Date, string];
    expect(id).to.equal("u1");
    expect(reason).to.equal("HTTP 503");
    expect(nextAttemptAt.getTime() - before).to.be.within(60_000, 61_000);
  });

  it("saves nothing for a spend with no calls", async () => {
    const r = stubUsageReports();
    expect(await UsageLedger.record("c1", "d1", { ...usage, calls: 0 })).to.equal(null);
    expect(r.created.calls).to.have.length(0);
  });

  it("still sends the spend when the database can't save it", async () => {
    stub(UsageReportRepo, "create", async () => {
      throw new Error("database down");
    });
    const notified = stub(ApiClient, "graphUpdated", async () => undefined);
    expect(await UsageLedger.report("c1", "d1", usage)).to.equal(true);
    expect(notified.calls[0]).to.deep.equal(["c1", "d1", usage, undefined]);
  });

  it("resends due spends with the same id, backs off the ones that fail, and prunes old sent ones", async () => {
    const now = new Date("2026-12-21T03:00:00Z");
    stub(UsageReportRepo, "listDue", async () => [row({ id: "u1" }), row({ id: "u2", attempts: 3, documentId: null })]);
    const sent = stub(UsageReportRepo, "markSent", async () => undefined);
    const failed = stub(UsageReportRepo, "markFailed", async () => undefined);
    const pruned = stub(UsageReportRepo, "pruneSent", async () => 4);
    const notified = stub(ApiClient, "graphUpdated", async (_c: string, _d: string | undefined, _u: unknown, id: string) => {
      if (id === "u2") throw new Error("ECONNREFUSED");
    });
    expect(await UsageLedger.flushDue(now)).to.deep.equal({ sent: 1, failed: 1 });
    expect(notified.calls.map((c) => [c[0], c[1], c[3]])).to.deep.equal([["c1", "d1", "u1"], ["c1", undefined, "u2"]]);
    expect(sent.calls[0]).to.deep.equal(["u1", now]);
    const [id, next, reason] = failed.calls[0] as [string, Date, string];
    expect([id, reason]).to.deep.equal(["u2", "Error"]);
    expect(next.getTime() - now.getTime()).to.equal(backoffMs(4));
    expect((pruned.calls[0][0] as Date).getTime()).to.equal(now.getTime() - USAGE_KEEP_SENT_MS);
  });

  it("waits 1, 2, 4... minutes between tries, never more than an hour", () => {
    expect([1, 2, 3, 4].map(backoffMs)).to.deep.equal([60_000, 120_000, 240_000, 480_000]);
    expect(backoffMs(20)).to.equal(USAGE_MAX_BACKOFF_MS);
  });

  describe("the signed callback", () => {
    const realFetch = globalThis.fetch;
    afterEach(() => {
      globalThis.fetch = realFetch;
    });

    function fakeFetch(status: number) {
      const sent: { url: string; init: RequestInit }[] = [];
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        sent.push({ url, init });
        return new Response(status === 204 ? null : "{}", { status });
      }) as typeof fetch;
      return sent;
    }

    it("carries the usage and its id, signed over the exact bytes", async () => {
      const sent = fakeFetch(204);
      await ApiClient.graphUpdated("c1", "d1", usage, "u1");
      const body = sent[0].init.body as string;
      expect(sent[0].url).to.equal("http://api.test/api/internal/graphify/callback");
      expect(JSON.parse(body)).to.deep.equal({ type: "graph.updated", caseId: "c1", documentId: "d1", usage, usageId: "u1" });
      const signature = (sent[0].init.headers as Record<string, string>)[SIGNATURE_HEADER];
      expect(verifySignature(body, signature, "test-callback-secret")).to.equal(true);
    });

    it("sends no usage id without usage", async () => {
      const sent = fakeFetch(204);
      await ApiClient.graphUpdated("c1", undefined, undefined, "u1");
      expect(JSON.parse(sent[0].init.body as string)).to.deep.equal({ type: "graph.updated", caseId: "c1" });
    });

    it("counts a 404 from the callback route as a failure, so the spend isn't marked sent", async () => {
      fakeFetch(404);
      let status = 0;
      await ApiClient.graphUpdated("c1", "d1", usage, "u1").catch((err: ApiError) => (status = err.status));
      expect(status).to.equal(404);
    });
  });
});

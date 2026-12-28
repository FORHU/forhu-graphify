import { expect } from "chai";
import request from "supertest";
import app from "../src/app";
import logger from "../src/utils/logger";
import MetricsMonitor from "../src/queues/metrics-monitor";
import MetricsSvc, { GraphifyMetrics, alarmsFor, percentile } from "../src/services/metrics.service";
import { ALARM_REPEAT_MS } from "../src/constants/thresholds.constants";
import { restoreAll, stub } from "./support/stub";

const healthy = (): GraphifyMetrics => ({
  at: "2026-12-09T00:00:00.000Z",
  queue: { waiting: 0, inFlight: 2, deadLetters: 0 },
  rebuilds: { due: 1, overdue: 0, last24h: { count: 10, failed: 0, p50Ms: 800, p95Ms: 3000, maxMs: 4000 }, failedLastHour: 0 },
  backfill: { pending: 0, submitted: 0, failed: 0, openBatches: 0, oldestOpenBatchMs: null },
  graph: { cases: 9, documents: 29, links: 11, entities: 30 },
  llm: { primary: "openai", fallback: "none", openaiUnavailable: null },
  usage: { unsent: 0, oldestUnsentMs: null },
});

describe("metrics and alarms", () => {
  afterEach(restoreAll);

  it("raises no alarm when all is well", () => {
    expect(alarmsFor(healthy())).to.deep.equal([]);
  });

  it("alarms on dead letters, a backlog, overdue or failing or slow rebuilds, and a stuck backfill", () => {
    const m = healthy();
    m.queue = { waiting: 1500, inFlight: 3, deadLetters: 2 };
    m.rebuilds = { due: 4, overdue: 4, last24h: { count: 5, failed: 3, p50Ms: 90_000, p95Ms: 200_000, maxMs: 250_000 }, failedLastHour: 3 };
    m.backfill = { pending: 0, submitted: 5, failed: 1, openBatches: 1, oldestOpenBatchMs: 26 * 3600_000 };
    expect(alarmsFor(m).map((a) => a.code)).to.deep.equal([
      "DEAD_LETTERS", "QUEUE_BACKLOG", "REBUILDS_OVERDUE", "REBUILDS_FAILING", "SLOW_REBUILDS", "BACKFILL_FAILED", "BATCH_OVERDUE",
    ]);
  });

  it("alarms while OpenAI is skipped for credits or its key", () => {
    const m = healthy();
    m.llm = { primary: "openai", fallback: "bedrock", openaiUnavailable: "quota" };
    const alarms = alarmsFor(m);
    expect(alarms.map((a) => a.code)).to.deep.equal(["OPENAI_UNAVAILABLE"]);
    expect(alarms[0].message).to.contain("out of credits");
  });

  it("alarms when the queues can't be read", () => {
    const m = healthy();
    m.queue = { waiting: null, inFlight: null, deadLetters: null };
    expect(alarmsFor(m).map((a) => a.code)).to.deep.equal(["SQS_UNREADABLE"]);
  });

  it("alarms when LLM usage has waited over an hour to reach the API's ledger, not before", () => {
    const m = healthy();
    m.usage = { unsent: 3, oldestUnsentMs: 30 * 60_000 };
    expect(alarmsFor(m)).to.deep.equal([]);
    m.usage = { unsent: 3, oldestUnsentMs: 61 * 60_000 };
    expect(alarmsFor(m).map((a) => a.code)).to.deep.equal(["USAGE_UNSENT"]);
  });

  it("takes percentiles by nearest rank", () => {
    expect(percentile([], 0.5)).to.equal(null);
    expect(percentile([1, 2, 3, 4], 0.5)).to.equal(2);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95)).to.equal(10);
  });

  it("logs an alarm when it starts, again only after an hour, and once when it clears", () => {
    const errors = stub(logger, "error", () => logger);
    const infos = stub(logger, "info", () => logger);
    const dead = [{ code: "DEAD_LETTERS" as const, message: "2 events" }];
    MetricsMonitor.report(dead, 0);
    MetricsMonitor.report(dead, 60_000);
    MetricsMonitor.report(dead, ALARM_REPEAT_MS);
    MetricsMonitor.report([], ALARM_REPEAT_MS + 1);
    expect(errors.calls.map((c) => c[0])).to.deep.equal(["Graphify alarm: DEAD_LETTERS", "Graphify alarm: DEAD_LETTERS"]);
    expect(infos.calls.map((c) => c[0])).to.deep.equal(["Graphify alarm cleared: DEAD_LETTERS"]);
  });

  it("serves the metrics and alarms to a caller with the service key", async () => {
    const m = healthy();
    m.queue.deadLetters = 1;
    stub(MetricsSvc, "snapshot", async () => m);
    expect((await request(app).get("/v1/metrics")).status).to.equal(401);
    const res = await request(app).get("/v1/metrics").set("Authorization", "Bearer test-service-key");
    expect(res.status).to.equal(200);
    expect(res.body.metrics.graph.documents).to.equal(29);
    expect(res.body.alarms.map((a: { code: string }) => a.code)).to.deep.equal(["DEAD_LETTERS"]);
  });
});

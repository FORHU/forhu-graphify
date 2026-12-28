import {
  GRAPHIFY_BATCH_ENABLED, GRAPHIFY_BEDROCK_MODEL, GRAPHIFY_EVENTS_QUEUE_URL, GRAPHIFY_LLM_ENABLED, GRAPHIFY_LLM_FALLBACK, GRAPHIFY_LLM_MODEL,
  GRAPHIFY_LLM_PRIMARY, ILOVELAWYER_API_URL, isProduction, missingRequiredConfig,
} from "./config";
import prisma from "./lib/prisma";
import { connectRedis, disconnectRedis } from "./lib/redis";
import GraphifyEventsQueue from "./queues/graphify-events.queue";
import CaseRebuildQueue from "./queues/case-rebuild.queue";
import BatchExtractQueue from "./queues/batch-extract.queue";
import MetricsMonitor from "./queues/metrics-monitor";
import UsageReportQueue from "./queues/usage-report.queue";
import logger from "./utils/logger";

// The event consumer, in its own process (as ilovelawyer-api's extraction-worker.ts), so building
// links never slows the REST server.
const SHUTDOWN_TIMEOUT_MS = 30_000;

async function start() {
  const missing = missingRequiredConfig({ GRAPHIFY_EVENTS_QUEUE_URL, ILOVELAWYER_API_URL });
  if (missing.length) {
    if (isProduction) throw new Error(`Missing required settings: ${missing.join(", ")}`);
    logger.warn("Missing settings for the worker", { missing });
  }

  await prisma.$connect();
  await connectRedis();
  GraphifyEventsQueue.start();
  CaseRebuildQueue.start();
  BatchExtractQueue.start();
  UsageReportQueue.start();
  MetricsMonitor.start();
  // Without OPENAI_API_KEY or Bedrock (or with GRAPHIFY_LLM_ENABLED=false) only the free links are made.
  logger.info("Graphify worker started", {
    entityExtraction: GRAPHIFY_LLM_ENABLED, backfillBatches: GRAPHIFY_BATCH_ENABLED, model: GRAPHIFY_LLM_MODEL,
    primary: GRAPHIFY_LLM_PRIMARY, fallback: GRAPHIFY_LLM_FALLBACK, ...(GRAPHIFY_LLM_PRIMARY === "bedrock" || GRAPHIFY_LLM_FALLBACK === "bedrock" ? { bedrockModel: GRAPHIFY_BEDROCK_MODEL } : {}),
  });

  const shutdown = async (signal: string) => {
    logger.info("Graphify worker shutting down", { signal });
    setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();
    MetricsMonitor.stop();
    await Promise.all([GraphifyEventsQueue.stop(), CaseRebuildQueue.stop(), BatchExtractQueue.stop(), UsageReportQueue.stop()]);
    await prisma.$disconnect().catch(() => {});
    await disconnectRedis();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

start().catch((err) => {
  logger.error("Graphify worker failed to start", { err });
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

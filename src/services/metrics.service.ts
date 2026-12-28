import { GRAPHIFY_EVENTS_DLQ_URL, GRAPHIFY_EVENTS_QUEUE_URL, GRAPHIFY_LLM_FALLBACK, GRAPHIFY_LLM_PRIMARY } from "../config";
import { openAiSkipReason } from "../lib/llm";
import { ALARM_QUEUE_BACKLOG, ALARM_REBUILD_FAILURES_PER_HOUR, ALARM_SLOW_REBUILD_MS, ALARM_USAGE_UNSENT_MS, BATCH_OVERDUE_MS, REBUILD_OVERDUE_MS } from "../constants/thresholds.constants";
import prisma from "../lib/prisma";
import { rebuildSchedule } from "../lib/redis";
import { queueDepth } from "../lib/sqs";
import UsageReportRepo from "../repositories/usage-report.repository";

/** A point-in-time view of graphify's health: what is waiting, how rebuilds are doing, how the backfill stands. */
export interface GraphifyMetrics {
  at: string;
  /** The events queue and its dead-letter queue; null where SQS couldn't be read. */
  queue: { waiting: number | null; inFlight: number | null; deadLetters: number | null };
  rebuilds: {
    /** Cases scheduled for a rebuild; null where Redis couldn't be read. */
    due: number | null;
    /** Of those, the ones due more than REBUILD_OVERDUE_MS ago: no worker is taking them. */
    overdue: number | null;
    last24h: { count: number; failed: number; p50Ms: number | null; p95Ms: number | null; maxMs: number | null };
    failedLastHour: number;
  };
  backfill: { pending: number; submitted: number; failed: number; openBatches: number; oldestOpenBatchMs: number | null };
  graph: { cases: number; documents: number; links: number; entities: number };
  /** Which provider reads first, the fallback, and why OpenAI is being skipped ("quota", "auth") or null. */
  llm: { primary: "openai" | "bedrock"; fallback: "bedrock" | "none"; openaiUnavailable: string | null };
  /** LLM spend not yet in the API's LlmUsage ledger (UsageReport rows the API hasn't acknowledged). */
  usage: { unsent: number; oldestUnsentMs: number | null };
}

export interface Alarm {
  code:
    | "SQS_UNREADABLE" | "DEAD_LETTERS" | "QUEUE_BACKLOG" | "REBUILDS_OVERDUE" | "REBUILDS_FAILING" | "SLOW_REBUILDS" | "BACKFILL_FAILED" | "BATCH_OVERDUE"
    | "OPENAI_UNAVAILABLE" | "USAGE_UNSENT";
  message: string;
}

/** The value at fraction `p` (0..1) of sorted numbers, nearest rank. */
export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

/** What needs a person: each alarm names one condition and the number behind it. */
export function alarmsFor(m: GraphifyMetrics): Alarm[] {
  const alarms: Alarm[] = [];
  if (m.queue.waiting === null || m.queue.deadLetters === null) alarms.push({ code: "SQS_UNREADABLE", message: "The events queue or its dead-letter queue can't be read" });
  if (m.queue.deadLetters) alarms.push({ code: "DEAD_LETTERS", message: `${m.queue.deadLetters} event(s) in the dead-letter queue: they failed 5 times and won't be retried` });
  if ((m.queue.waiting ?? 0) >= ALARM_QUEUE_BACKLOG) alarms.push({ code: "QUEUE_BACKLOG", message: `${m.queue.waiting} events waiting on the queue` });
  if (m.rebuilds.overdue) alarms.push({ code: "REBUILDS_OVERDUE", message: `${m.rebuilds.overdue} case rebuild(s) overdue: is the worker running?` });
  if (m.rebuilds.failedLastHour >= ALARM_REBUILD_FAILURES_PER_HOUR) alarms.push({ code: "REBUILDS_FAILING", message: `${m.rebuilds.failedLastHour} case rebuilds failed in the last hour` });
  if ((m.rebuilds.last24h.p95Ms ?? 0) > ALARM_SLOW_REBUILD_MS) alarms.push({ code: "SLOW_REBUILDS", message: `Case rebuilds take ${Math.round(m.rebuilds.last24h.p95Ms! / 1000)} s at the 95th percentile` });
  if (m.backfill.failed) alarms.push({ code: "BACKFILL_FAILED", message: `${m.backfill.failed} backfill document(s) failed 3 times; run npm run backfill:status` });
  if (m.llm.openaiUnavailable) {
    const why = m.llm.openaiUnavailable === "quota" ? "out of credits or over a spend limit" : "refusing graphify's key";
    alarms.push({ code: "OPENAI_UNAVAILABLE", message: `OpenAI is ${why}: documents are read through Bedrock and the backfill is held` });
  }
  if ((m.backfill.oldestOpenBatchMs ?? 0) > BATCH_OVERDUE_MS) alarms.push({ code: "BATCH_OVERDUE", message: "An OpenAI batch has been open for over 25 hours" });
  if ((m.usage.oldestUnsentMs ?? 0) > ALARM_USAGE_UNSENT_MS) {
    alarms.push({ code: "USAGE_UNSENT", message: `${m.usage.unsent} LLM usage report(s) not in the API's LlmUsage ledger, the oldest for over an hour` });
  }
  return alarms;
}

export default class MetricsSvc {
  static async snapshot(now = new Date()): Promise<GraphifyMetrics> {
    const dayAgo = new Date(now.getTime() - 24 * 3600_000);
    const hourAgo = new Date(now.getTime() - 3600_000);
    const [events, deadLetters, schedule, builds, failedLastHour, items, openBatches, cases, documents, links, entities, openaiUnavailable, unsentUsage] = await Promise.all([
      queueDepth(GRAPHIFY_EVENTS_QUEUE_URL),
      queueDepth(GRAPHIFY_EVENTS_DLQ_URL),
      rebuildSchedule.counts(REBUILD_OVERDUE_MS).catch(() => null),
      prisma.caseBuild.findMany({ where: { finishedAt: { gte: dayAgo } }, select: { status: true, startedAt: true, finishedAt: true } }),
      prisma.caseBuild.count({ where: { status: "FAILED", finishedAt: { gte: hourAgo } } }),
      prisma.batchItem.groupBy({ by: ["status"], _count: { _all: true } }),
      prisma.extractionBatch.findMany({ where: { status: "SUBMITTED" }, select: { submittedAt: true }, orderBy: { submittedAt: "asc" } }),
      prisma.graphDocument.findMany({ distinct: ["caseId"], select: { caseId: true } }).then((r) => r.length),
      prisma.graphDocument.count(),
      prisma.documentEdge.count({ where: { hiddenByClient: false } }),
      prisma.entity.count(),
      openAiSkipReason(),
      UsageReportRepo.unsentSummary(),
    ]);
    const durations = builds.filter((b) => b.finishedAt).map((b) => b.finishedAt!.getTime() - b.startedAt.getTime()).sort((a, b) => a - b);
    const byStatus = Object.fromEntries(items.map((i) => [i.status, i._count._all]));
    return {
      at: now.toISOString(),
      queue: { waiting: events?.waiting ?? null, inFlight: events?.inFlight ?? null, deadLetters: deadLetters ? deadLetters.waiting + deadLetters.inFlight : null },
      rebuilds: {
        due: schedule?.due ?? null,
        overdue: schedule?.overdue ?? null,
        last24h: {
          count: builds.length,
          failed: builds.filter((b) => b.status === "FAILED").length,
          p50Ms: percentile(durations, 0.5),
          p95Ms: percentile(durations, 0.95),
          maxMs: durations.at(-1) ?? null,
        },
        failedLastHour,
      },
      backfill: {
        pending: byStatus.PENDING ?? 0,
        submitted: byStatus.SUBMITTED ?? 0,
        failed: byStatus.FAILED ?? 0,
        openBatches: openBatches.length,
        oldestOpenBatchMs: openBatches.length ? now.getTime() - openBatches[0].submittedAt.getTime() : null,
      },
      graph: { cases, documents, links, entities },
      llm: { primary: GRAPHIFY_LLM_PRIMARY, fallback: GRAPHIFY_LLM_FALLBACK, openaiUnavailable },
      usage: { unsent: unsentUsage.count, oldestUnsentMs: unsentUsage.oldest ? now.getTime() - unsentUsage.oldest.getTime() : null },
    };
  }
}

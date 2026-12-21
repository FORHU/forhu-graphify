import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import type { LlmUsage } from "../lib/llm";

/** A saved spend waiting for, or already in, the API's LlmUsage ledger. */
export interface UsageReportRow {
  id: string;
  caseId: string;
  documentId: string | null;
  tenantCode: string | null;
  attempts: number;
  usage: LlmUsage;
}

const rowSelect = {
  id: true, caseId: true, documentId: true, tenantCode: true, attempts: true, purpose: true, batch: true, model: true,
  calls: true, inputTokens: true, outputTokens: true, cachedInputTokens: true,
} as const;

type Selected = Prisma.UsageReportGetPayload<{ select: typeof rowSelect }>;

const toRow = (r: Selected): UsageReportRow => ({
  id: r.id,
  caseId: r.caseId,
  documentId: r.documentId,
  tenantCode: r.tenantCode,
  attempts: r.attempts,
  usage: {
    model: r.model, calls: r.calls, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cachedInputTokens: r.cachedInputTokens,
    purpose: r.purpose === "clusters" ? "clusters" : "entities",
    ...(r.batch ? { batch: true } : {}),
  },
});

/** graphify's own record of luna's spend (services/usage-ledger.service.ts). */
export default class UsageReportRepo {
  static async create(caseId: string, documentId: string | null, tenantCode: string | null, usage: LlmUsage): Promise<string> {
    const row = await prisma.usageReport.create({
      data: {
        caseId, documentId, tenantCode, purpose: usage.purpose ?? "entities", batch: usage.batch === true, model: usage.model,
        calls: usage.calls, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: usage.cachedInputTokens,
      },
      select: { id: true },
    });
    return row.id;
  }

  static async markSent(id: string, at = new Date()): Promise<void> {
    await prisma.usageReport.update({ where: { id }, data: { sentAt: at, lastError: null, attempts: { increment: 1 } } });
  }

  static async markFailed(id: string, nextAttemptAt: Date, reason: string): Promise<void> {
    await prisma.usageReport.update({ where: { id }, data: { attempts: { increment: 1 }, nextAttemptAt, lastError: reason.slice(0, 100) } });
  }

  /** Unsent reports whose next try is due, oldest first. */
  static async listDue(now: Date, limit: number): Promise<UsageReportRow[]> {
    const rows = await prisma.usageReport.findMany({
      where: { sentAt: null, nextAttemptAt: { lte: now } },
      orderBy: { createdAt: "asc" },
      take: limit,
      select: rowSelect,
    });
    return rows.map(toRow);
  }

  static async unsentSummary(): Promise<{ count: number; oldest: Date | null }> {
    const [count, oldest] = await Promise.all([
      prisma.usageReport.count({ where: { sentAt: null } }),
      prisma.usageReport.findFirst({ where: { sentAt: null }, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
    ]);
    return { count, oldest: oldest?.createdAt ?? null };
  }

  static async pruneSent(before: Date): Promise<number> {
    return (await prisma.usageReport.deleteMany({ where: { sentAt: { lt: before } } })).count;
  }
}

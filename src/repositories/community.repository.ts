import { LlmUsage } from "../lib/llm";
import prisma from "../lib/prisma";
import { STUCK_BUILD_MS } from "../constants/thresholds.constants";
import { ClusterResult, PreviousCommunity } from "../services/case-cluster";

export default class CommunityRepo {
  static listForCase(caseId: string): Promise<PreviousCommunity[]> {
    return prisma.community.findMany({ where: { caseId }, select: { id: true, label: true, memberIds: true } });
  }

  static listLabels(caseId: string) {
    return prisma.community.findMany({ where: { caseId }, select: { id: true, label: true, memberIds: true }, orderBy: { createdAt: "asc" } });
  }

  /** Writes one rebuild's result: kept groups updated, new ones created, gone ones removed, and every
   * document of the case given its group and rank (archived ones none). One transaction. */
  static async saveBuild(caseId: string, activeIds: string[], result: ClusterResult, labels: (string | null)[]): Promise<void> {
    await prisma.$transaction(
      async (tx) => {
        const ids: string[] = [];
        for (const [i, c] of result.communities.entries()) {
          const data = { memberIds: c.memberIds, label: labels[i] ?? null };
          const row = c.id ? await tx.community.update({ where: { id: c.id }, data, select: { id: true } }) : await tx.community.create({ data: { caseId, ...data }, select: { id: true } });
          ids.push(row.id);
        }
        await tx.graphDocument.updateMany({ where: { caseId, id: { notIn: activeIds } }, data: { communityId: null, pageRank: 0 } });
        for (const id of activeIds) {
          const index = result.communityOf.get(id);
          await tx.graphDocument.update({ where: { id }, data: { communityId: index === undefined ? null : ids[index], pageRank: result.pageRank.get(id) ?? 0 } });
        }
        await tx.community.deleteMany({ where: { caseId, id: { notIn: ids } } });
      },
      { timeout: 60_000 },
    );
  }
}

export class CaseBuildRepo {
  static lastSucceeded(caseId: string) {
    return prisma.caseBuild.findFirst({ where: { caseId, status: "SUCCEEDED" }, orderBy: { version: "desc" }, select: { version: true, readySetFingerprint: true, finishedAt: true } });
  }

  static latest(caseId: string) {
    return prisma.caseBuild.findFirst({ where: { caseId }, orderBy: { version: "desc" }, select: { version: true, status: true, startedAt: true, finishedAt: true } });
  }

  static async start(caseId: string, fingerprint: string): Promise<{ id: string; version: number }> {
    const last = await prisma.caseBuild.findFirst({ where: { caseId }, orderBy: { version: "desc" }, select: { version: true } });
    return prisma.caseBuild.create({ data: { caseId, version: (last?.version ?? 0) + 1, status: "RUNNING", readySetFingerprint: fingerprint }, select: { id: true, version: true } });
  }

  static async finish(id: string, status: "SUCCEEDED" | "FAILED", usage: LlmUsage | null, errorCode: string | null = null): Promise<void> {
    await prisma.caseBuild.update({
      where: { id },
      data: { status, finishedAt: new Date(), errorCode, tokensIn: usage?.inputTokens ?? 0, tokensOut: usage?.outputTokens ?? 0 },
    });
  }

  /** Builds left RUNNING by a worker that died: marked FAILED; returns their cases to schedule again. */
  static async failStuck(): Promise<string[]> {
    const stuck = await prisma.caseBuild.findMany({
      where: { status: "RUNNING", startedAt: { lt: new Date(Date.now() - STUCK_BUILD_MS) } },
      select: { id: true, caseId: true },
    });
    if (!stuck.length) return [];
    await prisma.caseBuild.updateMany({ where: { id: { in: stuck.map((b) => b.id) } }, data: { status: "FAILED", errorCode: "STUCK", finishedAt: new Date() } });
    return [...new Set(stuck.map((b) => b.caseId))];
  }
}

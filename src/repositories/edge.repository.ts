import { EdgeKind, Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { FreeLink } from "../services/free-links";
import { EntityLink } from "../services/entity-links";

export interface EdgeRow {
  id: string;
  sourceDocId: string;
  targetDocId: string;
  kind: EdgeKind;
  weight: number;
  confidence: number;
  provenance: string;
  reason: string;
  evidence: Prisma.JsonValue;
}

const EDGE_SELECT = {
  id: true, sourceDocId: true, targetDocId: true, kind: true, weight: true,
  confidence: true, provenance: true, reason: true, evidence: true,
} as const;

export default class EdgeRepo {
  /** Makes `links` the document's whole set of links of `kinds`: upserts each, removes the ones that no
   * longer hold. An upsert never touches hiddenByClient, so a link the client hid stays hidden. */
  static async replaceForDocument(caseId: string, documentId: string, kinds: EdgeKind[], links: FreeLink[]): Promise<void> {
    await prisma.$transaction(async (tx) => {
      for (const link of links) {
        const data = {
          weight: link.weight, confidence: link.confidence, provenance: link.provenance,
          reason: link.reason, evidence: [] as Prisma.InputJsonValue, model: null,
        };
        await tx.documentEdge.upsert({
          where: { sourceDocId_targetDocId_kind: { sourceDocId: link.sourceDocId, targetDocId: link.targetDocId, kind: link.kind } },
          create: { caseId, sourceDocId: link.sourceDocId, targetDocId: link.targetDocId, kind: link.kind, ...data },
          update: data,
        });
      }
      const keep = links.map((l) => `${l.sourceDocId}|${l.targetDocId}|${l.kind}`);
      const existing = await tx.documentEdge.findMany({
        where: { kind: { in: kinds }, OR: [{ sourceDocId: documentId }, { targetDocId: documentId }] },
        select: { id: true, sourceDocId: true, targetDocId: true, kind: true },
      });
      const stale = existing.filter((e) => !keep.includes(`${e.sourceDocId}|${e.targetDocId}|${e.kind}`)).map((e) => e.id);
      if (stale.length) await tx.documentEdge.deleteMany({ where: { id: { in: stale } } });
    });
  }

  /** Makes `links` the case's whole set of links of `kinds` (the entity links, rebuilt case-wide): upserts each
   * with its evidence, removes the rest. hiddenByClient is never touched, so a hidden link stays hidden. */
  static async replaceForCase(caseId: string, kinds: EdgeKind[], links: EntityLink[], model: string | null): Promise<void> {
    await prisma.$transaction(async (tx) => {
      for (const link of links) {
        const data = {
          weight: link.weight, confidence: link.confidence, provenance: link.provenance,
          reason: link.reason, evidence: link.evidence as unknown as Prisma.InputJsonValue, model,
        };
        await tx.documentEdge.upsert({
          where: { sourceDocId_targetDocId_kind: { sourceDocId: link.sourceDocId, targetDocId: link.targetDocId, kind: link.kind } },
          create: { caseId, sourceDocId: link.sourceDocId, targetDocId: link.targetDocId, kind: link.kind, ...data },
          update: data,
        });
      }
      const keep = new Set(links.map((l) => `${l.sourceDocId}|${l.targetDocId}|${l.kind}`));
      const existing = await tx.documentEdge.findMany({ where: { caseId, kind: { in: kinds } }, select: { id: true, sourceDocId: true, targetDocId: true, kind: true } });
      const stale = existing.filter((e) => !keep.has(`${e.sourceDocId}|${e.targetDocId}|${e.kind}`)).map((e) => e.id);
      if (stale.length) await tx.documentEdge.deleteMany({ where: { id: { in: stale } } });
    }, { timeout: 60_000 });
  }

  /** Visible links between active documents of the case. */
  static listVisible(caseId: string, filters: { kinds?: EdgeKind[]; minConfidence?: number } = {}): Promise<EdgeRow[]> {
    return prisma.documentEdge.findMany({
      where: {
        caseId,
        hiddenByClient: false,
        source: { status: "ACTIVE" },
        target: { status: "ACTIVE" },
        ...(filters.kinds?.length ? { kind: { in: filters.kinds } } : {}),
        ...(filters.minConfidence !== undefined ? { confidence: { gte: filters.minConfidence } } : {}),
      },
      select: EDGE_SELECT,
      orderBy: { createdAt: "asc" },
    });
  }

  /** "These aren't related": scoped to the case, so one case's caller can't touch another's links. */
  static async setHidden(caseId: string, edgeId: string, hidden: boolean): Promise<boolean> {
    const result = await prisma.documentEdge.updateMany({ where: { id: edgeId, caseId }, data: { hiddenByClient: hidden } });
    return result.count > 0;
  }
}

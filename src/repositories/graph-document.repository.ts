import { GraphDocumentStatus, Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { FingerprintedDocument } from "../services/free-links";

export interface GraphDocumentInput {
  id: string;
  caseId: string;
  tenantCode: string;
  name: string;
  mimeType: string | null;
  extractionRevision: string | null;
  contentHash: string | null;
  simhash: bigint | null;
  centroid: number[] | null;
  status: GraphDocumentStatus;
  threadKey: string | null;
}

export interface NodeRow {
  id: string;
  name: string;
  mimeType: string | null;
  extractionRevision?: string | null;
  communityId?: string | null;
  pageRank?: number;
}

function vectorLiteral(values: number[]): string {
  if (!values.every((v) => Number.isFinite(v))) throw new Error("Centroid has a non-finite value");
  return `[${values.join(",")}]`;
}

export default class GraphDocumentRepo {
  static findById(id: string) {
    return prisma.graphDocument.findUnique({
      where: { id },
      select: { id: true, caseId: true, extractionRevision: true, entitiesRevision: true, status: true, processedAt: true },
    });
  }

  /** Writes every column, the centroid through raw SQL (Prisma can't write pgvector). */
  static async upsert(doc: GraphDocumentInput): Promise<void> {
    const centroid = doc.centroid ? vectorLiteral(doc.centroid) : null;
    await prisma.$executeRaw`
      INSERT INTO "GraphDocument"
        ("id", "caseId", "tenantCode", "name", "mimeType", "extractionRevision", "contentHash", "simhash",
         "centroid", "status", "threadKey", "processedAt", "createdAt", "updatedAt")
      VALUES
        (${doc.id}, ${doc.caseId}, ${doc.tenantCode}, ${doc.name}, ${doc.mimeType}, ${doc.extractionRevision},
         ${doc.contentHash}, ${doc.simhash}, ${centroid}::vector, ${doc.status}::"GraphDocumentStatus", ${doc.threadKey}, now(), now(), now())
      ON CONFLICT ("id") DO UPDATE SET
        "caseId" = EXCLUDED."caseId", "tenantCode" = EXCLUDED."tenantCode", "name" = EXCLUDED."name",
        "mimeType" = EXCLUDED."mimeType", "extractionRevision" = EXCLUDED."extractionRevision",
        "contentHash" = EXCLUDED."contentHash", "simhash" = EXCLUDED."simhash", "centroid" = EXCLUDED."centroid",
        "status" = EXCLUDED."status", "threadKey" = EXCLUDED."threadKey", "processedAt" = now(), "updatedAt" = now()
    `;
  }

  static async setStatus(id: string, status: GraphDocumentStatus): Promise<{ caseId: string } | null> {
    const rows = await prisma.graphDocument.updateMany({ where: { id }, data: { status } });
    if (!rows.count) return null;
    return prisma.graphDocument.findUnique({ where: { id }, select: { caseId: true } });
  }

  /** Links go with it (ON DELETE CASCADE). */
  /** Removes the document with its mentions, links and backfill row (cascade). Its group's label may have been
   * written from its names, so it is cleared; the case's next rebuild names the group again from what remains. */
  static async delete(id: string): Promise<{ caseId: string } | null> {
    const doc = await prisma.graphDocument.findUnique({ where: { id }, select: { caseId: true, communityId: true } });
    if (!doc) return null;
    await prisma.$transaction([
      prisma.graphDocument.deleteMany({ where: { id } }),
      ...(doc.communityId ? [prisma.community.updateMany({ where: { id: doc.communityId }, data: { label: null } })] : []),
    ]);
    return { caseId: doc.caseId };
  }

  /** The document's mentions are going (AI consent withdrawn): its group's label, which may use them, goes too. */
  static async clearGroupLabel(id: string): Promise<void> {
    const doc = await prisma.graphDocument.findUnique({ where: { id }, select: { communityId: true } });
    if (doc?.communityId) await prisma.community.updateMany({ where: { id: doc.communityId }, data: { label: null } });
  }

  /** The extractionRevision luna last read for entities; null clears it (consent withdrawn). */
  static async setEntitiesRevision(id: string, revision: string | null): Promise<void> {
    await prisma.graphDocument.updateMany({ where: { id }, data: { entitiesRevision: revision } });
  }

  static async listActiveIds(caseId: string): Promise<string[]> {
    const rows = await prisma.graphDocument.findMany({ where: { caseId, status: "ACTIVE" }, select: { id: true } });
    return rows.map((r) => r.id);
  }

  /** Everything graphify holds for the case: documents with their links, mentions and backfill rows (cascade),
   * entities, groups (their labels are made from names) and builds. One transaction. */
  static async deleteCase(caseId: string): Promise<number> {
    const [docs] = await prisma.$transaction([
      prisma.graphDocument.deleteMany({ where: { caseId } }),
      prisma.entity.deleteMany({ where: { caseId } }),
      prisma.community.deleteMany({ where: { caseId } }),
      prisma.caseBuild.deleteMany({ where: { caseId } }),
    ]);
    return docs.count;
  }

  /** Every active document of the case with its fingerprints, for exact and near-copy checks. */
  static listFingerprints(caseId: string, exceptId: string): Promise<FingerprintedDocument[]> {
    return prisma.graphDocument.findMany({
      where: { caseId, status: "ACTIVE", id: { not: exceptId } },
      select: { id: true, name: true, contentHash: true, simhash: true, threadKey: true },
    });
  }

  /** The nearest active documents of the same case by centroid cosine similarity (HNSW index). */
  static async nearestByCentroid(caseId: string, id: string, centroid: number[], limit: number): Promise<{ id: string; similarity: number }[]> {
    const literal = vectorLiteral(centroid);
    const rows = await prisma.$queryRaw<{ id: string; similarity: number }[]>(Prisma.sql`
      SELECT "id", 1 - ("centroid" <=> ${literal}::vector) AS similarity
      FROM "GraphDocument"
      WHERE "caseId" = ${caseId} AND "id" <> ${id} AND "status" = 'ACTIVE' AND "centroid" IS NOT NULL
      ORDER BY "centroid" <=> ${literal}::vector
      LIMIT ${limit}
    `);
    return rows.map((r) => ({ id: r.id, similarity: Number(r.similarity) }));
  }

  /** What a case rebuild needs per active document; `labelable` is false when luna may not read it. */
  /** The case's tenant code, from any of its documents (they all share it); null when unknown or empty. */
  static async tenantOfCase(caseId: string): Promise<string | null> {
    const doc = await prisma.graphDocument.findFirst({ where: { caseId, tenantCode: { not: "" } }, select: { tenantCode: true } });
    return doc?.tenantCode ?? null;
  }

  static async listForBuild(caseId: string): Promise<{ id: string; name: string; labelable: boolean }[]> {
    const rows = await prisma.graphDocument.findMany({ where: { caseId, status: "ACTIVE" }, select: { id: true, name: true, entitiesRevision: true } });
    return rows.map((r) => ({ id: r.id, name: r.name, labelable: r.entitiesRevision !== null }));
  }

  static listActiveNodes(caseId: string): Promise<NodeRow[]> {
    return prisma.graphDocument.findMany({
      where: { caseId, status: "ACTIVE" },
      select: { id: true, name: true, mimeType: true, extractionRevision: true, communityId: true, pageRank: true },
      orderBy: { createdAt: "asc" },
    });
  }

  static async caseSummary(caseId: string) {
    const [documents, links, last] = await Promise.all([
      prisma.graphDocument.count({ where: { caseId, status: "ACTIVE" } }),
      prisma.documentEdge.count({ where: { caseId, hiddenByClient: false, source: { status: "ACTIVE" }, target: { status: "ACTIVE" } } }),
      prisma.graphDocument.findFirst({ where: { caseId }, orderBy: { processedAt: "desc" }, select: { processedAt: true } }),
    ]);
    return { documents, links, lastProcessedAt: last?.processedAt ?? null };
  }
}

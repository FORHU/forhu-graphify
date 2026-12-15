import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";

type Mention = {
  documentId: string; chunkIndex: number; page: number | null; text: string; quote: string; revision: string;
  entity: { id: string; type: string; canonicalName: string };
};

/** Check document, entity and indexed revision before applying the result limit. A given
 * mention must still be verified against the passage and revision in the owning API. */
export default async function evidenceMentions(caseId: string, query: string, limit: number) {
  const terms = [...new Set(query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? [])].slice(0, 24);
  const rank = terms.length ? Prisma.join(terms.map(term => Prisma.sql`CASE WHEN
    lower(e."canonicalName") = ${term} OR lower(m.text) = ${term} THEN 4
    WHEN strpos(lower(e."canonicalName"), ${term}) > 0 OR strpos(lower(m.text), ${term}) > 0 THEN 2
    WHEN strpos(lower(m.quote), ${term}) > 0 THEN 1 ELSE 0 END`), " + ") : Prisma.sql`0`;
  const mentions = await prisma.$queryRaw<Mention[]>`
    SELECT "documentId", "chunkIndex", page, text, quote, revision, entity
    FROM (
      SELECT m."documentId", m."chunkIndex", m.page, m.id, m.text, m.quote, d."extractionRevision" AS revision,
        json_build_object('id', e.id, 'type', e.type, 'canonicalName', e."canonicalName") AS entity,
        ${rank} AS score
      FROM "Mention" m
      JOIN "GraphDocument" d ON d.id = m."documentId" AND d."caseId" = m."caseId"
      JOIN "Entity" e ON e.id = m."entityId" AND e."caseId" = m."caseId"
      WHERE m."caseId" = ${caseId} AND d.status = 'ACTIVE' AND d."entitiesRevision" = d."extractionRevision"
        AND d."extractionRevision" <> '' AND m.quote <> ''
    ) candidates
    ${terms.length ? Prisma.sql`WHERE score > 0` : Prisma.empty}
    ORDER BY score DESC, "documentId", "chunkIndex", id LIMIT ${limit}`;
  return { caseId, mentions };
}

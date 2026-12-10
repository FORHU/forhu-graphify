import { EdgeKind, EdgeProvenance, EntityType, MentionRole } from "@prisma/client";
import { MAX_EVIDENCE_PER_LINK, MIN_SHARED_IDF } from "../constants/thresholds.constants";
import { orderedPair } from "./free-links";

/** The kinds rebuilt from a case's mentions. Rebuilding replaces these and no others. */
export const ENTITY_KINDS: EdgeKind[] = ["SHARES_ENTITY", "REFERENCES", "SAME_EVENT"];

export interface CaseEntity {
  id: string;
  type: EntityType;
  canonicalName: string;
}

export interface CaseMention {
  entityId: string;
  documentId: string;
  role: MentionRole | null;
  page: number | null;
  quote: string;
}

export interface EvidenceItem {
  documentId: string;
  page: number | null;
  quote: string;
  entity: string;
  role?: MentionRole | null;
}

export interface EntityLink {
  sourceDocId: string;
  targetDocId: string;
  kind: EdgeKind;
  weight: number;
  confidence: number;
  provenance: EdgeProvenance;
  reason: string;
  evidence: EvidenceItem[];
}

/** Rare names say more: ln((N + 1) / (df + 0.5)), where df is how many of the N active documents mention it. */
export function idf(documentCount: number, activeDocuments: number): number {
  return Math.log((activeDocuments + 1) / (documentCount + 0.5));
}

const round = (n: number) => Math.round(n * 1000) / 1000;

function listNames(names: string[]): string {
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

/**
 * Every entity link of a case, from its mentions in active documents:
 * - SHARES_ENTITY: both name the same person, organisation, amount, address, identifier or clause. Weighted by
 *   the IDF of what they share; a name in nearly every document adds almost nothing. Dates alone don't link.
 * - REFERENCES: one cites an identifier (invoice 4471) that the other carries as its own.
 * - SAME_EVENT: both describe the same dated event.
 * The mentions' quotes were checked against the text, so names are EXTRACTED; an event match is INFERRED.
 */
export function computeEntityLinks(entities: CaseEntity[], mentions: CaseMention[], activeDocIds: string[]) {
  const active = new Set(activeDocIds);
  const N = active.size;
  const byEntity = new Map<string, Map<string, CaseMention[]>>();
  for (const m of mentions) {
    if (!active.has(m.documentId)) continue;
    const docs = byEntity.get(m.entityId) ?? new Map<string, CaseMention[]>();
    docs.set(m.documentId, [...(docs.get(m.documentId) ?? []), m]);
    byEntity.set(m.entityId, docs);
  }

  const stats = new Map<string, { documentCount: number; idf: number }>();
  for (const e of entities) {
    const df = byEntity.get(e.id)?.size ?? 0;
    stats.set(e.id, { documentCount: df, idf: round(df ? idf(df, N) : 0) });
  }

  type Shared = { entity: CaseEntity; idf: number; a: CaseMention[]; b: CaseMention[] };
  const pairs = new Map<string, { kind: EdgeKind; shared: Shared[] }>();
  const add = (kind: EdgeKind, x: string, y: string, shared: Shared) => {
    const [s, t] = orderedPair(x, y);
    const id = `${s}|${t}|${kind}`;
    const entry = pairs.get(id) ?? { kind, shared: [] };
    entry.shared.push(s === x ? shared : { ...shared, a: shared.b, b: shared.a });
    pairs.set(id, entry);
  };

  for (const e of entities) {
    const docs = byEntity.get(e.id);
    if (!docs || docs.size < 2 || e.type === "DATE") continue;
    const ids = [...docs.keys()].sort();
    const weight = stats.get(e.id)!.idf;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const [x, y] = [ids[i], ids[j]];
        const shared = { entity: e, idf: weight, a: docs.get(x)!, b: docs.get(y)! };
        if (e.type === "EVENT") add("SAME_EVENT", x, y, shared);
        else if (e.type === "DOCUMENT_REF") {
          const xSelf = shared.a.some((m) => m.role === "SELF");
          const ySelf = shared.b.some((m) => m.role === "SELF");
          const xCites = shared.a.some((m) => m.role === "CITED");
          const yCites = shared.b.some((m) => m.role === "CITED");
          if ((xCites && ySelf) || (yCites && xSelf)) add("REFERENCES", x, y, shared);
          else add("SHARES_ENTITY", x, y, shared);
        } else add("SHARES_ENTITY", x, y, shared);
      }
    }
  }

  const links: EntityLink[] = [];
  for (const [id, { kind, shared }] of pairs) {
    const [sourceDocId, targetDocId] = id.split("|");
    shared.sort((p, q) => q.idf - p.idf);
    const total = shared.reduce((sum, s) => sum + s.idf, 0);
    if (kind === "SHARES_ENTITY" && total < MIN_SHARED_IDF) continue;
    const evidence = shared.slice(0, MAX_EVIDENCE_PER_LINK / 2).flatMap((s) =>
      [s.a[0], s.b[0]].map((m) => ({ documentId: m.documentId, page: m.page, quote: m.quote, entity: s.entity.canonicalName, ...(kind === "REFERENCES" ? { role: m.role } : {}) })),
    );
    const names = shared.map((s) => s.entity.canonicalName);
    if (kind === "SHARES_ENTITY") {
      const weight = round(1 - Math.exp(-total / 2));
      links.push({ sourceDocId, targetDocId, kind, weight, confidence: round(Math.min(0.95, 0.6 + 0.1 * shared.length)), provenance: "EXTRACTED", reason: `Both mention ${listNames(names)}`, evidence });
    } else if (kind === "REFERENCES") {
      links.push({ sourceDocId, targetDocId, kind, weight: 0.9, confidence: 0.9, provenance: "EXTRACTED", reason: `One refers to ${listNames(names)}, which the other is`, evidence });
    } else {
      links.push({ sourceDocId, targetDocId, kind, weight: 0.8, confidence: 0.8, provenance: "INFERRED", reason: `Both describe ${listNames(names)}`, evidence });
    }
  }
  return { links, stats };
}

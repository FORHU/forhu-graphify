import { EntityType } from "@prisma/client";
import { EdgeRow } from "../repositories/edge.repository";
import { NodeRow } from "../repositories/graph-document.repository";

export interface CommunityInfo {
  id: string;
  label: string | null;
}

export interface BuildInfo {
  version: number;
  finishedAt: Date | null;
}

export interface GraphExtras {
  centerId?: string;
  depth?: number;
  /** The case's groups, for the legend. Only groups with a member in the graph are listed. */
  communities?: CommunityInfo[];
  /** Per document, the entities its details card lists. */
  entities?: Map<string, { id: string; type: EntityType; name: string }[]>;
  build?: BuildInfo | null;
}

/** graphology's serialised format (`graph.export()` / `graph.import()`), so the client loads it as is. */
export interface SerializedGraph {
  options: { type: "undirected"; multi: true; allowSelfLoops: false };
  attributes: {
    caseId: string;
    documentCount: number;
    linkCount: number;
    centerId?: string;
    depth?: number;
    communities: { id: string; label: string | null; size: number }[];
    build: { version: number; finishedAt: string | null } | null;
  };
  nodes: {
    key: string;
    attributes: {
      name: string;
      mimeType: string | null;
      extractionRevision: string | null;
      degree: number;
      community: string | null;
      pageRank: number;
      entities: { id: string; type: EntityType; name: string }[];
    };
  }[];
  edges: {
    key: string;
    source: string;
    target: string;
    undirected: true;
    attributes: { kind: string; weight: number; confidence: number; provenance: string; reason: string; evidence: unknown };
  }[];
}

/** Links whose both ends are among `nodes`; anything else (an archived or deleted end) is left out. */
function edgesBetween(nodes: NodeRow[], edges: EdgeRow[]): EdgeRow[] {
  const ids = new Set(nodes.map((n) => n.id));
  return edges.filter((e) => ids.has(e.sourceDocId) && ids.has(e.targetDocId));
}

export function toSerializedGraph(caseId: string, nodes: NodeRow[], allEdges: EdgeRow[], extra: GraphExtras = {}): SerializedGraph {
  const edges = edgesBetween(nodes, allEdges);
  const degree = new Map<string, Set<string>>();
  for (const e of edges) {
    if (!degree.has(e.sourceDocId)) degree.set(e.sourceDocId, new Set());
    if (!degree.has(e.targetDocId)) degree.set(e.targetDocId, new Set());
    degree.get(e.sourceDocId)!.add(e.targetDocId);
    degree.get(e.targetDocId)!.add(e.sourceDocId);
  }
  const sizes = new Map<string, number>();
  for (const n of nodes) if (n.communityId) sizes.set(n.communityId, (sizes.get(n.communityId) ?? 0) + 1);
  const communities = (extra.communities ?? []).filter((c) => sizes.has(c.id)).map((c) => ({ id: c.id, label: c.label, size: sizes.get(c.id)! }));
  const listed = new Set(communities.map((c) => c.id));
  return {
    options: { type: "undirected", multi: true, allowSelfLoops: false },
    attributes: {
      caseId,
      documentCount: nodes.length,
      linkCount: edges.length,
      ...(extra.centerId !== undefined ? { centerId: extra.centerId } : {}),
      ...(extra.depth !== undefined ? { depth: extra.depth } : {}),
      communities,
      build: extra.build ? { version: extra.build.version, finishedAt: extra.build.finishedAt?.toISOString() ?? null } : null,
    },
    nodes: nodes.map((n) => ({
      key: n.id,
      attributes: {
        name: n.name,
        mimeType: n.mimeType,
        extractionRevision: n.extractionRevision ?? null,
        degree: degree.get(n.id)?.size ?? 0,
        community: n.communityId && listed.has(n.communityId) ? n.communityId : null,
        pageRank: n.pageRank ?? 0,
        entities: extra.entities?.get(n.id) ?? [],
      },
    })),
    edges: edges.map((e) => ({
      key: e.id,
      source: e.sourceDocId,
      target: e.targetDocId,
      undirected: true,
      attributes: { kind: e.kind, weight: e.weight, confidence: e.confidence, provenance: e.provenance, reason: e.reason, evidence: e.evidence },
    })),
  };
}

/** The documents within `depth` links of `centerId` (breadth-first), as in Obsidian's local graph. */
export function localNodes(centerId: string, nodes: NodeRow[], edges: EdgeRow[], depth: number): NodeRow[] {
  const neighbours = new Map<string, string[]>();
  for (const e of edgesBetween(nodes, edges)) {
    neighbours.set(e.sourceDocId, [...(neighbours.get(e.sourceDocId) ?? []), e.targetDocId]);
    neighbours.set(e.targetDocId, [...(neighbours.get(e.targetDocId) ?? []), e.sourceDocId]);
  }
  const reached = new Set([centerId]);
  let frontier = [centerId];
  for (let step = 0; step < depth && frontier.length; step++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const n of neighbours.get(id) ?? []) {
        if (!reached.has(n)) {
          reached.add(n);
          next.push(n);
        }
      }
    }
    frontier = next;
  }
  return nodes.filter((n) => reached.has(n.id));
}

export interface Connection {
  document: { id: string; name: string; mimeType: string | null };
  /** The strongest link's weight, for ordering. */
  strength: number;
  links: { id: string; kind: string; reason: string; confidence: number; provenance: string; evidence: unknown }[];
}

/** One entry per connected document, its links grouped under it, strongest first. */
export function connectionsOf(documentId: string, nodes: NodeRow[], edges: EdgeRow[], limit: number): Connection[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const grouped = new Map<string, Connection>();
  for (const e of edgesBetween(nodes, edges)) {
    const otherId = e.sourceDocId === documentId ? e.targetDocId : e.targetDocId === documentId ? e.sourceDocId : null;
    if (!otherId) continue;
    const other = byId.get(otherId)!;
    const entry = grouped.get(otherId) ?? { document: { id: other.id, name: other.name, mimeType: other.mimeType }, strength: 0, links: [] };
    entry.strength = Math.max(entry.strength, e.weight);
    entry.links.push({ id: e.id, kind: e.kind, reason: e.reason, confidence: e.confidence, provenance: e.provenance, evidence: e.evidence });
    grouped.set(otherId, entry);
  }
  return [...grouped.values()].sort((a, b) => b.strength - a.strength).slice(0, limit);
}

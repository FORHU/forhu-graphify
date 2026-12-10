import Graph from "graphology";
import louvain from "graphology-communities-louvain";
import pagerank from "graphology-metrics/centrality/pagerank";
import { COMMUNITY_KEEP_SIMILARITY, COMMUNITY_RELABEL_BELOW } from "../constants/thresholds.constants";

export interface ClusterEdge {
  sourceDocId: string;
  targetDocId: string;
  weight: number;
}

export interface PreviousCommunity {
  id: string;
  label: string | null;
  memberIds: string[];
}

export interface ClusteredCommunity {
  /** A previous community's id when this group is mostly the same documents; null for a new group. */
  id: string | null;
  memberIds: string[];
  /** Carried over when the group barely changed; null when luna should name it. */
  label: string | null;
  needsLabel: boolean;
}

export interface ClusterResult {
  communities: ClusteredCommunity[];
  /** Index into `communities` per document; documents with no links or alone in a group are absent. */
  communityOf: Map<string, number>;
  /** 0..1, the case's top document is 1; 0 for documents with no links. */
  pageRank: Map<string, number>;
}

/** A seeded generator, so the same case graph always gives the same groups (no colours shuffling on refresh). */
export function seededRng(seed: string): () => number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 3432918353), (h = (h << 13) | (h >>> 19));
  return () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
}

function jaccard(a: string[], b: string[]): number {
  const sb = new Set(b);
  const shared = a.filter((x) => sb.has(x)).length;
  return shared / (new Set([...a, ...b]).size || 1);
}

/**
 * Groups a case's documents and ranks them, from its visible links between active documents:
 * Louvain communities (several links of one pair count as one, weights summed) and weighted PageRank.
 * Groups are matched to the previous rebuild's by shared members, so ids and labels stay put while the
 * case grows; a group that changed a lot, or is new, is marked for luna to name.
 */
export function clusterCase(caseId: string, documentIds: string[], edges: ClusterEdge[], previous: PreviousCommunity[]): ClusterResult {
  const graph = new Graph({ type: "undirected", multi: false, allowSelfLoops: false });
  for (const id of documentIds) graph.addNode(id);
  for (const e of edges) {
    if (!graph.hasNode(e.sourceDocId) || !graph.hasNode(e.targetDocId) || e.sourceDocId === e.targetDocId) continue;
    if (graph.hasEdge(e.sourceDocId, e.targetDocId)) graph.updateEdgeAttribute(e.sourceDocId, e.targetDocId, "weight", (w: number) => w + e.weight);
    else graph.addEdge(e.sourceDocId, e.targetDocId, { weight: e.weight });
  }

  const empty: ClusterResult = { communities: [], communityOf: new Map(), pageRank: new Map(documentIds.map((id) => [id, 0])) };
  if (graph.size === 0) return empty;

  const mapping = louvain(graph, { getEdgeWeight: "weight", rng: seededRng(caseId) });
  const groups = new Map<number, string[]>();
  for (const [node, group] of Object.entries(mapping)) {
    if (graph.degree(node) === 0) continue;
    groups.set(group, [...(groups.get(group) ?? []), node]);
  }
  // Largest first, then by first member, so indexes are stable for the same input.
  const memberLists = [...groups.values()]
    .filter((m) => m.length >= 2)
    .map((m) => m.sort())
    .sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));

  // Greedy matching to previous groups, best overlap first.
  const candidates: { i: number; prev: PreviousCommunity; similarity: number }[] = [];
  memberLists.forEach((members, i) => {
    for (const prev of previous) {
      const similarity = jaccard(members, prev.memberIds);
      if (similarity >= COMMUNITY_KEEP_SIMILARITY) candidates.push({ i, prev, similarity });
    }
  });
  candidates.sort((a, b) => b.similarity - a.similarity);
  const matched = new Map<number, { prev: PreviousCommunity; similarity: number }>();
  const usedPrev = new Set<string>();
  for (const c of candidates) {
    if (matched.has(c.i) || usedPrev.has(c.prev.id)) continue;
    matched.set(c.i, c);
    usedPrev.add(c.prev.id);
  }

  const communities: ClusteredCommunity[] = memberLists.map((memberIds, i) => {
    const m = matched.get(i);
    const keepLabel = !!m && !!m.prev.label && m.similarity >= COMMUNITY_RELABEL_BELOW;
    return { id: m?.prev.id ?? null, memberIds, label: keepLabel ? m!.prev.label : null, needsLabel: !keepLabel };
  });
  const communityOf = new Map<string, number>();
  communities.forEach((c, i) => c.memberIds.forEach((id) => communityOf.set(id, i)));

  const ranks = pagerank(graph, { getEdgeWeight: "weight" });
  const linked = documentIds.filter((id) => graph.degree(id) > 0);
  const top = Math.max(...linked.map((id) => ranks[id]), 0) || 1;
  const pageRank = new Map(documentIds.map((id) => [id, graph.degree(id) > 0 ? Math.round((ranks[id] / top) * 1000) / 1000 : 0]));
  return { communities, communityOf, pageRank };
}

/** What a build is computed from; an unchanged fingerprint means the last build still holds. */
export function buildFingerprint(documentIds: string[], edges: (ClusterEdge & { id: string })[], labelsAllowed: string[]): string {
  const docs = [...documentIds].sort().join(",");
  const links = edges.map((e) => `${e.id}:${e.weight}`).sort().join(",");
  return `${docs}|${links}|${[...labelsAllowed].sort().join(",")}`;
}

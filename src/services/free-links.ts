import { EdgeKind, EdgeProvenance } from "@prisma/client";
import {
  NEAR_DUPLICATE_MAX_HAMMING,
  SIMILAR_CONTENT_MIN,
  VERSION_OF_MAX,
  VERSION_OF_MIN,
} from "../constants/thresholds.constants";
import { hammingDistance, titlesLookAlike } from "../utils/text-fingerprint";

/** The link kinds found with code only (no LLM). Rebuilding a document's free links replaces these and no others. */
export const FREE_KINDS: EdgeKind[] = ["DUPLICATE", "VERSION_OF", "SIMILAR_CONTENT", "SAME_THREAD"];

export interface FingerprintedDocument {
  id: string;
  name: string;
  contentHash: string | null;
  simhash: bigint | null;
  /** Normalised email subject (utils/text-fingerprint.ts threadKeyOf), when the text is an email. */
  threadKey?: string | null;
}

export interface Candidate extends FingerprintedDocument {
  /** Centroid cosine similarity to the new document, when it was among the nearest; else undefined. */
  similarity?: number;
}

export interface FreeLink {
  sourceDocId: string;
  targetDocId: string;
  kind: EdgeKind;
  weight: number;
  confidence: number;
  provenance: EdgeProvenance;
  reason: string;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/** At most one free link per pair, strongest kind first: exact copy, near-copy, version, similar.
 * Reasons are plain words for the client and never a judgment about the documents. */
export function linkFor(doc: FingerprintedDocument, other: Candidate): Omit<FreeLink, "sourceDocId" | "targetDocId"> | null {
  if (doc.contentHash && doc.contentHash === other.contentHash) {
    return { kind: "DUPLICATE", weight: 1, confidence: 1, provenance: "EXTRACTED", reason: "Same content" };
  }
  if (doc.simhash !== null && other.simhash !== null) {
    const distance = hammingDistance(doc.simhash, other.simhash);
    if (distance <= NEAR_DUPLICATE_MAX_HAMMING) {
      const confidence = round(1 - distance / 64);
      return { kind: "DUPLICATE", weight: confidence, confidence, provenance: "INFERRED", reason: "Nearly the same text" };
    }
  }
  const similarity = other.similarity;
  if (similarity === undefined) return null;
  if (similarity >= VERSION_OF_MIN && similarity < VERSION_OF_MAX && titlesLookAlike(doc.name, other.name)) {
    const confidence = round(similarity);
    return { kind: "VERSION_OF", weight: confidence, confidence, provenance: "INFERRED", reason: "Looks like another version of the same document" };
  }
  if (similarity >= SIMILAR_CONTENT_MIN) {
    const confidence = round(similarity);
    return { kind: "SIMILAR_CONTENT", weight: confidence, confidence, provenance: "INFERRED", reason: "Similar content" };
  }
  return null;
}

/** Undirected links store the smaller id as the source, so a pair has one row whichever document came first. */
export function orderedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

/** Free links between `doc` and every candidate (other documents of the same case). */
export function computeFreeLinks(doc: FingerprintedDocument, candidates: Candidate[]): FreeLink[] {
  const links: FreeLink[] = [];
  for (const other of candidates) {
    if (other.id === doc.id) continue;
    const [sourceDocId, targetDocId] = orderedPair(doc.id, other.id);
    const link = linkFor(doc, other);
    if (link) links.push({ sourceDocId, targetDocId, ...link });
    // An email thread is its own kind, so a reply can be both SAME_THREAD and SIMILAR_CONTENT to the original.
    if (doc.threadKey && doc.threadKey === other.threadKey) {
      links.push({ sourceDocId, targetDocId, kind: "SAME_THREAD", weight: 0.9, confidence: 0.9, provenance: "EXTRACTED", reason: "Same email thread" });
    }
  }
  return links;
}

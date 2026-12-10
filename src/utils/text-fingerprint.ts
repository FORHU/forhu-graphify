import { createHash } from "node:crypto";

/** Lower case, punctuation folded to spaces, runs of whitespace collapsed: two copies of a document
 * that differ only in line breaks or extraction spacing produce the same text. */
export function normalizeText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const MASK_64 = (1n << 64n) - 1n;

/** 64-bit FNV-1a of a string. */
function fnv1a64(value: string): bigint {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(value, "utf8")) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & MASK_64;
  }
  return hash;
}

/** 64-bit simhash over word 3-shingles of normalised text: similar texts get fingerprints that differ
 * in few bits. Returned as a signed 64-bit value, the range Postgres BIGINT stores. Null for empty text. */
export function simhash64(normalized: string): bigint | null {
  const words = normalized.split(" ").filter(Boolean);
  if (!words.length) return null;
  const shingles = words.length < 3 ? [words.join(" ")] : words.slice(0, -2).map((_, i) => words.slice(i, i + 3).join(" "));
  const weights = new Array<number>(64).fill(0);
  for (const shingle of shingles) {
    const h = fnv1a64(shingle);
    for (let bit = 0; bit < 64; bit++) weights[bit] += (h >> BigInt(bit)) & 1n ? 1 : -1;
  }
  let unsigned = 0n;
  for (let bit = 0; bit < 64; bit++) if (weights[bit] > 0) unsigned |= 1n << BigInt(bit);
  return BigInt.asIntN(64, unsigned);
}

export function hammingDistance(a: bigint, b: bigint): number {
  let x = BigInt.asUintN(64, a) ^ BigInt.asUintN(64, b);
  let count = 0;
  while (x) {
    x &= x - 1n;
    count++;
  }
  return count;
}

const VERSION_WORDS = new Set(["v", "ver", "version", "final", "signed", "draft", "copy", "rev", "revised", "updated", "new", "old", "scan", "scanned"]);

/** A file name reduced to what stays the same across versions: no extension, version words, numbers or dates.
 * "Lease_v2 (signed).pdf" and "lease final.docx" both become "lease". */
export function titleStem(fileName: string): string {
  return normalizeText(fileName.replace(/\.[a-z0-9]{1,5}$/i, ""))
    .split(" ")
    .filter((word) => word && !VERSION_WORDS.has(word) && !/^\d+$/.test(word) && !/^v\d+$/.test(word))
    .join(" ");
}

/** True when two file names look like versions of one document: same stem, or word sets overlapping by 60% or more. */
export function titlesLookAlike(a: string, b: string): boolean {
  const sa = titleStem(a);
  const sb = titleStem(b);
  if (!sa || !sb) return false;
  if (sa === sb) return true;
  const wa = new Set(sa.split(" "));
  const wb = new Set(sb.split(" "));
  const shared = [...wa].filter((w) => wb.has(w)).length;
  return shared / new Set([...wa, ...wb]).size >= 0.6;
}

const REPLY_PREFIX = /^(?:(?:re|fw|fwd|aw|sv|wg|답장|전달)\s*(?:\[\d+\])?\s*:\s*)+/i;

/** The thread an email belongs to: its Subject line with "Re:", "Fwd:" and the like removed, normalised.
 * Null unless the text has both a From and a Subject header near the top, or the subject is too short to mean much. */
export function threadKeyOf(text: string): string | null {
  const head = text.slice(0, 5000);
  if (!/^\s*(from|보낸 사람)\s*:/im.test(head)) return null;
  const subject = head.match(/^\s*(?:subject|제목)\s*:\s*(.+)$/im)?.[1];
  if (!subject) return null;
  const key = normalizeText(subject.trim().replace(REPLY_PREFIX, ""));
  return key.length >= 6 ? key : null;
}

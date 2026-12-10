/** Scores graphify's links against hand-labelled document pairs (`npm run eval`). */

export interface LabelledPair {
  caseId: string;
  a: string;
  b: string;
  /** The link kinds a person reading both documents says should be there; [] for "not linked". */
  kinds: string[];
}

export interface FoundLink {
  caseId: string;
  sourceDocId: string;
  targetDocId: string;
  kind: string;
}

export interface KindScore {
  kind: string;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  precision: number | null;
  recall: number | null;
}

const pairKey = (caseId: string, x: string, y: string) => (x < y ? `${caseId}|${x}|${y}` : `${caseId}|${y}|${x}`);

/** Precision and recall per kind, over the labelled pairs only: a link between two documents nobody
 * labelled is neither right nor wrong. */
export function scoreLinks(labels: LabelledPair[], found: FoundLink[], kinds: string[]): KindScore[] {
  const expected = new Map(labels.map((l) => [pairKey(l.caseId, l.a, l.b), new Set(l.kinds)]));
  const got = new Map<string, Set<string>>();
  for (const f of found) {
    const key = pairKey(f.caseId, f.sourceDocId, f.targetDocId);
    if (!expected.has(key)) continue;
    got.set(key, (got.get(key) ?? new Set()).add(f.kind));
  }
  return kinds.map((kind) => {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    for (const [key, want] of expected) {
      const has = got.get(key)?.has(kind) ?? false;
      if (has && want.has(kind)) tp++;
      else if (has) fp++;
      else if (want.has(kind)) fn++;
    }
    return {
      kind, truePositives: tp, falsePositives: fp, falseNegatives: fn,
      precision: tp + fp ? Math.round((tp / (tp + fp)) * 1000) / 1000 : null,
      recall: tp + fn ? Math.round((tp / (tp + fn)) * 1000) / 1000 : null,
    };
  });
}

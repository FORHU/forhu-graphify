/**
 * npm run eval [-- labels-file]: precision and recall of each link kind against hand-labelled pairs.
 * Reads graphify's own database (DATABASE_URL), so run it after the labelled cases were ingested.
 * Phase 2 is done at precision >= 0.85 and recall >= 0.75 on SHARES_ENTITY and REFERENCES.
 */
import { existsSync, readFileSync } from "node:fs";
import prisma from "../src/lib/prisma";
import { LabelledPair, scoreLinks } from "../src/services/eval-score";

const KINDS = ["DUPLICATE", "VERSION_OF", "SIMILAR_CONTENT", "SAME_THREAD", "SHARES_ENTITY", "REFERENCES", "SAME_EVENT"];
const TARGETS: Record<string, { precision: number; recall: number }> = {
  SHARES_ENTITY: { precision: 0.85, recall: 0.75 },
  REFERENCES: { precision: 0.85, recall: 0.75 },
};

async function main() {
  const file = process.argv[2] || "eval/labels.json";
  if (!existsSync(file)) {
    console.error(`No labels at ${file}. Copy eval/labels.example.json to eval/labels.json and fill in real case and`);
    console.error("document ids from graphify's database, with the link kinds each pair should have (see eval/README.md).");
    process.exitCode = 1;
    return;
  }
  const labels = JSON.parse(readFileSync(file, "utf8")) as LabelledPair[];
  if (labels.some((l) => [l.caseId, l.a, l.b].some((id) => !id || id.startsWith("<")))) {
    console.error(`${file} still has placeholder ids ("<case id>", "<document id>"): replace them with real ones.`);
    process.exitCode = 1;
    return;
  }
  const caseIds = [...new Set(labels.map((l) => l.caseId))];
  // Hidden links count too: the eval measures what graphify found, not what a client chose to hide.
  const found = await prisma.documentEdge.findMany({ where: { caseId: { in: caseIds } }, select: { caseId: true, sourceDocId: true, targetDocId: true, kind: true } });
  const scores = scoreLinks(labels, found, KINDS);
  console.table(scores);
  let pass = true;
  for (const [kind, target] of Object.entries(TARGETS)) {
    const s = scores.find((x) => x.kind === kind)!;
    const ok = (s.precision ?? 0) >= target.precision && (s.recall ?? 0) >= target.recall;
    pass &&= ok;
    console.log(`${kind}: ${ok ? "meets" : "below"} target (precision >= ${target.precision}, recall >= ${target.recall})`);
  }
  console.log(`${labels.length} labelled pairs in ${caseIds.length} case(s)`);
  process.exitCode = pass ? 0 : 1;
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

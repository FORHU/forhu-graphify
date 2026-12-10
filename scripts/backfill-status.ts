/**
 * npm run backfill:status: how far the entity backfill through the OpenAI Batch API has got. Reads graphify's own
 * database (DATABASE_URL). The backfill is done when nothing is PENDING or SUBMITTED and no batch is open.
 */
import prisma from "../src/lib/prisma";
import BatchRepo from "../src/repositories/batch.repository";

const STATUSES = ["PENDING", "SUBMITTED", "DONE", "SKIPPED", "FAILED"];

async function main() {
  const counts = await BatchRepo.countsByStatus();
  console.log("Backfill documents");
  for (const status of STATUSES) console.log(`  ${status.padEnd(10)} ${counts[status] ?? 0}`);

  const skipped = await prisma.batchItem.groupBy({ by: ["status", "note"], where: { status: { in: ["SKIPPED", "FAILED"] } }, _count: { _all: true } });
  if (skipped.length) {
    console.log("\nWhy skipped or failed");
    for (const row of skipped) console.log(`  ${row.status.padEnd(10)} ${(row.note ?? "-").padEnd(18)} ${row._count._all}`);
  }

  const batches = await BatchRepo.recentBatches(10);
  if (batches.length) {
    console.log("\nLatest batches");
    for (const b of batches) {
      console.log(`  ${b.openaiBatchId}  ${b.status.padEnd(9)} openai=${b.openaiStatus ?? "-"}  documents=${b.documentCount}  requests=${b.requestCount}  sent=${b.submittedAt.toISOString()}`);
    }
  }

  const open = (counts.PENDING ?? 0) + (counts.SUBMITTED ?? 0);
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  console.log(`\nGraph documents: ${await prisma.graphDocument.count()}`);
  if (!total) {
    // Nothing queued is not the same as finished: the worker may not have read the backfill's events yet, or every
    // document was read directly or has no AI consent (those get free links only and are never queued).
    console.log("Nothing has been queued for a batch yet. Check the worker is running and has read the backfill's events.");
  } else {
    console.log(open ? `Still to finish: ${open} document(s).` : "Nothing pending: the backfill is finished.");
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

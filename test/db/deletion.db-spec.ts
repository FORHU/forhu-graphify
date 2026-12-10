import { expect } from "chai";
import { randomUUID } from "crypto";
import ApiClient, { ApiDocument } from "../../src/lib/api-client";
import Llm from "../../src/lib/llm";
import prisma from "../../src/lib/prisma";
import { rebuildSchedule } from "../../src/lib/redis";
import BatchRepo from "../../src/repositories/batch.repository";
import CaseRebuildQueue from "../../src/queues/case-rebuild.queue";
import CaseBuildSvc from "../../src/services/case-build.service";
import CommunityLabelSvc from "../../src/services/community-label.service";
import IngestSvc from "../../src/services/ingest.service";
import { restoreAll, stub } from "../support/stub";

// Phase 5's deletion guarantee, against a real Postgres (npm run test:db, which uses a separate *_test
// database): once a document or a case is deleted, nothing read from it survives anywhere in graphify:
// no mention, quote, spelling, link evidence, group label, file name or vector.

const TABLES = ["GraphDocument", "DocumentEdge", "Entity", "Mention", "Community", "CaseBuild", "BatchItem", "ExtractionBatch", "ProcessedEvent"];
const CASE_TABLES = ["GraphDocument", "DocumentEdge", "Entity", "Mention", "Community", "CaseBuild", "BatchItem"];

/** Every row of every graphify table that contains `needle` anywhere, as "Table: row". */
async function rowsContaining(needle: string): Promise<string[]> {
  const found: string[] = [];
  for (const table of TABLES) {
    const rows = await prisma.$queryRawUnsafe<{ row: string }[]>(
      `SELECT row_to_json(t)::text AS row FROM "${table}" t WHERE row_to_json(t)::text ILIKE $1`,
      `%${needle}%`,
    );
    found.push(...rows.map((r) => `${table}: ${r.row.slice(0, 160)}`));
  }
  return found;
}

async function caseRowCounts(caseId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of CASE_TABLES) {
    const [{ n }] = await prisma.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${table}" WHERE "caseId" = $1`, caseId);
    counts[table] = Number(n);
  }
  return counts;
}

/** A unit vector leaning towards one axis, so the case also gets centroid (vector) rows. */
function centroid(axis: number): number[] {
  const v = new Array(1536).fill(0.01);
  v[axis] = 1;
  return v;
}

// The marker word sits in A's file name, its text, the quote and spelling luna finds in it, and the group label.
const MARK = "Zebrowski";
const SECOND = "Quokka";

describe("deletion leaves nothing behind (database)", function () {
  this.timeout(60_000);
  const caseId = `dbtest-${randomUUID()}`;
  const id = (name: string) => `${caseId}-${name}`;
  const texts: Record<string, string> = {
    A: `Invoice from ${MARK} Plumbing. Total due: one thousand two hundred pounds (${MARK} rate), payable to Acme Ltd.`,
    B: `Receipt from Acme Ltd for £1,200 received with thanks. Reference ${SECOND}-77.`,
    C: "Bank statement: transfer of £1,200 to Acme Ltd on 3 March.",
    D: "Photo of the kitchen ceiling after the leak.",
    E: "Tenancy agreement for the flat, signed by both parties.",
  };
  const names: Record<string, string> = { A: `${MARK} invoice.pdf`, B: "Receipt.pdf", C: "Statement.pdf", D: "Ceiling.jpg", E: "Tenancy.pdf" };
  const docs = new Map(Object.keys(texts).map((k, i) => [id(k), { key: k, axis: i }]));
  const deleted = new Set<string>();

  before(function () {
    const url = process.env.DATABASE_URL ?? "";
    // This spec writes and deletes rows: never against a database that isn't a test one.
    if (!/\/[^/?]+_test(\?|$)/.test(url)) throw new Error("test:db needs DATABASE_URL to name a *_test database");
  });

  // A run stopped half-way leaves its case behind; it would match the searches below.
  before(async () => {
    for (const table of [...CASE_TABLES].reverse()) await prisma.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "caseId" LIKE 'dbtest-%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM "ProcessedEvent" WHERE "eventId" LIKE 'dbtest-%'`);
  });

  beforeEach(() => {
    stub(ApiClient, "getDocument", async (docId: string): Promise<ApiDocument | null> => {
      const d = docs.get(docId);
      if (!d || deleted.has(docId)) return null;
      return {
        id: docId, caseId, tenantCode: "UK", name: names[d.key], mimeType: "application/pdf",
        extractionRevision: "r1", status: "ACTIVE", aiAllowed: true, centroid: centroid(d.axis),
      };
    });
    stub(ApiClient, "getChunks", async (docId: string) => ({ chunks: [{ index: 0, page: 1, text: texts[docs.get(docId)!.key] }], nextAfter: null }));
    stub(ApiClient, "graphUpdated", async () => undefined);
    stub(CaseRebuildQueue, "schedule", async () => undefined);
    stub(CaseRebuildQueue, "cancel", async () => undefined);
    stub(rebuildSchedule, "lock", async () => true);
    stub(rebuildSchedule, "unlock", async () => undefined);
    // luna, answering from the text it is shown: the same amount in three documents, A spelling it longest.
    stub(Llm, "structured", async (call: { user: string }) => {
      const amount = (text: string, quote: string) => ({ type: "AMOUNT", text, value: "GBP 1200.00", role: null, chunk: 0, quote });
      const org = { type: "ORGANIZATION", text: "Acme Ltd", value: null, role: null, chunk: 0, quote: "Acme Ltd" };
      let mentions: unknown[] = [];
      if (call.user.includes(texts.A)) mentions = [amount(`one thousand two hundred pounds (${MARK} rate)`, `one thousand two hundred pounds (${MARK} rate)`), org];
      else if (call.user.includes(texts.B)) mentions = [amount("£1,200", `Acme Ltd for £1,200 received`), org];
      else if (call.user.includes(texts.C)) mentions = [amount("£1,200", "transfer of £1,200 to Acme Ltd"), org];
      return { parsed: { mentions }, usage: { model: "test", calls: 1, inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 } };
    });
    stub(CommunityLabelSvc, "label", async (groups: unknown[]) => ({
      labels: groups.map(() => `${MARK} rate payments`),
      usage: { model: "test", calls: 1, inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
    }));
  });

  afterEach(restoreAll);

  after(async () => {
    await prisma.$executeRawUnsafe(`DELETE FROM "ProcessedEvent" WHERE "eventId" LIKE $1`, `${caseId}%`);
    await prisma.$disconnect();
  });

  const ready = (key: string) => IngestSvc.handle({ type: "document.ready", eventId: `${caseId}-ready-${key}`, documentId: id(key), caseId });

  it("builds the case first: mentions, a shared-amount link, a named group", async () => {
    for (const key of Object.keys(texts)) expect(await ready(key)).to.equal("linked");
    expect(await CaseBuildSvc.rebuild(caseId)).to.equal("built");
    await BatchRepo.enqueue(id("C"), caseId, "r2");

    expect((await rowsContaining(MARK)).length).to.be.greaterThan(3);
    const amount = await prisma.entity.findFirstOrThrow({ where: { caseId, type: "AMOUNT" } });
    expect(amount.canonicalName).to.contain(MARK);
    const links = await prisma.documentEdge.count({ where: { caseId, kind: "SHARES_ENTITY" } });
    expect(links).to.be.greaterThan(0);
    expect(await prisma.community.count({ where: { caseId, label: { contains: MARK } } })).to.be.greaterThan(0);
  });

  it("document.deleted removes every trace of the document, including its spelling of a shared name and its group's label", async () => {
    deleted.add(id("A"));
    expect(await IngestSvc.handle({ type: "document.deleted", eventId: `${caseId}-deleted-A`, documentId: id("A"), caseId })).to.equal("removed");

    expect(await rowsContaining(MARK)).to.deep.equal([]);
    const amount = await prisma.entity.findFirstOrThrow({ where: { caseId, type: "AMOUNT" } });
    expect(amount.canonicalName).to.equal("£1,200");
    expect(await prisma.mention.count({ where: { documentId: id("A") } })).to.equal(0);
    // The other documents keep their own links and mentions.
    expect(await prisma.mention.count({ where: { documentId: id("B") } })).to.be.greaterThan(0);
  });

  it("the next rebuild names the group again and forgets the document's id", async () => {
    stub(CommunityLabelSvc, "label", async (groups: unknown[]) => ({
      labels: groups.map(() => "Payments to Acme"),
      usage: { model: "test", calls: 1, inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
    }));
    expect(await CaseBuildSvc.rebuild(caseId)).to.equal("built");
    expect(await rowsContaining(id("A"))).to.deep.equal([]);
    expect(await rowsContaining(MARK)).to.deep.equal([]);
  });

  it("case.deleted removes everything graphify held for the case", async () => {
    expect(await IngestSvc.handle({ type: "case.deleted", eventId: `${caseId}-deleted-case`, caseId })).to.equal("case-removed");
    const counts = await caseRowCounts(caseId);
    expect(counts).to.deep.equal(Object.fromEntries(CASE_TABLES.map((t) => [t, 0])));
    expect(await rowsContaining(SECOND)).to.deep.equal([]);
    expect(await rowsContaining("Acme")).to.deep.equal([]);
  });
});

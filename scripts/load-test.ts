/**
 * npm run load-test -- [--documents 2000] [--llm] [--budget 0.50] [--keep] [--timeout-minutes 60]
 *
 * Phase 5's load test: one case of 2,000 synthetic documents (invoices, letters, email threads, near-copies and
 * versions, the size case-post-extraction was built for) through graphify's real worker code, its database and
 * Redis. It uses its own LocalStack queue (graphify-load-test, with a dead-letter queue) and a fake ilovelawyer-api
 * on a local port serving the documents, so your dev queue, API and data are never touched.
 *
 * Without --llm only the free links are made (no OpenAI calls). With --llm luna reads every document directly, as
 * for a new upload: real OpenAI calls, priced at the end (about $1 for 2,000 short documents).
 *
 * Passes when every document is linked, nothing reaches the dead-letter queue and the case rebuild succeeds; with
 * --budget, also when the LLM cost of the case is within it. The case is deleted afterwards (and checked gone)
 * unless --keep. Stop your own `npm run dev:worker` first: it shares Redis's rebuild schedule and could take the
 * load-test case's rebuild.
 */
import "dotenv/config";
import http from "node:http";
import { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  PurgeQueueCommand,
  SQSClient,
  SendMessageBatchCommand,
} from "@aws-sdk/client-sqs";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string, fallback: string) => {
  const at = args.indexOf(name);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};

const DOCUMENTS = Number(option("--documents", "2000"));
const USE_LLM = flag("--llm");
const BUDGET = args.includes("--budget") ? Number(option("--budget", "0")) : undefined;
const KEEP = flag("--keep");
const TIMEOUT_MS = Number(option("--timeout-minutes", "60")) * 60_000;
/** gpt-5.6-luna's price in ilovelawyer-api's llm-pricing.constants.ts, USD per million tokens. */
const PRICE = { input: 0.2, output: 1.2 };
const QUEUE = "graphify-load-test";

// ---------------------------------------------------------------------------------------------------------------
// Synthetic case: deterministic, so two runs are comparable.

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VENDORS = ["Acme Plumbing Ltd", "Brightside Lettings", "Carter & Sons Builders", "Delta Electrical", "Evergreen Property Management", "Fairway Insurance", "Greenleaf Cleaning", "Harbour Bank plc"];
const PEOPLE = ["Maria Reyes", "James Okafor", "Priya Shah", "Tom Fletcher", "Grace Liu", "Daniel Novak", "Aisha Bello", "Owen Hughes"];
const TOPICS = [
  { name: "Deposit dispute", words: "deposit returned deductions inventory check-out cleaning damage protection scheme" },
  { name: "Leak and repairs", words: "leak ceiling damp repairs contractor plumber water damage inspection" },
  { name: "Rent arrears", words: "rent arrears payment schedule overdue balance reminder standing order" },
  { name: "Insurance claim", words: "claim policy excess loss adjuster contents cover assessment" },
  { name: "Tenancy terms", words: "tenancy agreement clause notice break term renewal guarantor" },
  { name: "Noise complaint", words: "noise neighbour complaint evenings disturbance warning council" },
];

interface SyntheticDoc {
  id: string;
  name: string;
  text: string;
  topic: number;
  centroid: number[];
}

function topicVector(topic: number, next: () => number): number[] {
  const v = new Array(1536).fill(0).map(() => (next() - 0.5) * 0.02);
  for (let i = 0; i < 24; i++) v[(topic * 97 + i * 13) % 1536] += 1;
  return v;
}

function buildCase(caseId: string, count: number): SyntheticDoc[] {
  const next = rng(42);
  const pick = <T>(list: T[]) => list[Math.floor(next() * list.length)];
  const docs: SyntheticDoc[] = [];
  for (let i = 0; i < count; i++) {
    const topic = i % TOPICS.length;
    const t = TOPICS[topic];
    const vendor = pick(VENDORS);
    const person = pick(PEOPLE);
    const amount = (100 + Math.floor(next() * 4900)).toFixed(2);
    const day = 1 + Math.floor(next() * 28);
    const filler = Array.from({ length: 40 }, () => pick(t.words.split(" "))).join(" ");
    const kind = i % 5;
    let name: string;
    let text: string;
    if (i % 25 === 24 && docs.length) {
      // A near-copy of an earlier document: one word changed.
      const original = docs[docs.length - 3] ?? docs[0];
      docs.push({ ...original, id: `${caseId}-doc-${i}`, name: `Copy of ${original.name}`, text: original.text.replace(/\.$/, " (copy)."), centroid: original.centroid });
      continue;
    } else if (kind === 0) {
      name = `Invoice ${vendor} ${1000 + i}.pdf`;
      text = `INVOICE INV-${1000 + i}\nFrom ${vendor} to ${person}.\nDate ${day} March 2026. Amount due GBP ${amount}.\nRe: ${t.name}. ${filler}.`;
    } else if (kind === 1) {
      name = `Letter from ${vendor} ${i}.pdf`;
      text = `Dear ${person},\nWe write about the ${t.name.toLowerCase()} and our invoice INV-${1000 + i - 1}. ${filler}. A payment of GBP ${amount} is requested by ${day} April 2026.\nYours sincerely, ${vendor}.`;
    } else if (kind === 2) {
      name = `Email ${t.name} ${i}.eml`;
      text = `From: ${person} <tenant@example.com>\nTo: ${vendor}\nSubject: ${i % 2 ? "Re: " : ""}${t.name} at Flat ${1 + (topic % 4)}\n\n${filler}. Please see the invoice INV-${1000 + i - 2}.`;
    } else if (kind === 3) {
      name = `Contract ${t.name} v${1 + Math.floor(i / 30)}.pdf`;
      text = `AGREEMENT between ${person} and ${vendor} concerning the ${t.name.toLowerCase()}. Clause ${1 + (i % 9)}: ${filler}. Fee GBP ${amount}.`;
    } else {
      name = `Notes ${i}.txt`;
      text = `Notes on the ${t.name.toLowerCase()} with ${person}, ${day} May 2026. ${filler}.`;
    }
    docs.push({ id: `${caseId}-doc-${i}`, name, text, topic, centroid: topicVector(topic, next) });
  }
  return docs;
}

/** ~600-character chunks, as the API's extraction makes them. */
function chunksOf(text: string): { index: number; page: number | null; text: string }[] {
  const out: { index: number; page: number | null; text: string }[] = [];
  for (let i = 0, index = 0; i < text.length; i += 600, index++) out.push({ index, page: 1, text: text.slice(i, i + 600) });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Fake ilovelawyer-api: the three internal routes graphify calls.

interface FakeApi {
  url: string;
  callbacks: number;
  usage: { calls: number; inputTokens: number; outputTokens: number };
  close(): Promise<void>;
}

async function startFakeApi(caseId: string, docs: SyntheticDoc[]): Promise<FakeApi> {
  const byId = new Map(docs.map((d) => [d.id, d]));
  const state = { callbacks: 0, usage: { calls: 0, inputTokens: 0, outputTokens: 0 } };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    const chunksMatch = url.pathname.match(/^\/api\/internal\/graphify\/documents\/([^/]+)\/chunks$/);
    const docMatch = url.pathname.match(/^\/api\/internal\/graphify\/documents\/([^/]+)$/);
    if (req.method === "GET" && chunksMatch) {
      const doc = byId.get(decodeURIComponent(chunksMatch[1]));
      if (!doc) return send(404);
      const after = Number(url.searchParams.get("after") ?? -1);
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const page = chunksOf(doc.text).filter((c) => c.index > after).slice(0, limit);
      const all = chunksOf(doc.text);
      return send(200, { chunks: page, nextAfter: page.length && page[page.length - 1].index < all[all.length - 1].index ? page[page.length - 1].index : null });
    }
    if (req.method === "GET" && docMatch) {
      const doc = byId.get(decodeURIComponent(docMatch[1]));
      if (!doc) return send(404);
      return send(200, {
        id: doc.id, caseId, tenantCode: "UK", name: doc.name, mimeType: "application/pdf",
        extractionRevision: "r1", status: "ACTIVE", aiAllowed: USE_LLM, centroid: doc.centroid,
      });
    }
    if (req.method === "POST" && url.pathname === "/api/internal/graphify/callback") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        state.callbacks++;
        try {
          const usage = JSON.parse(body).usage;
          if (usage) {
            state.usage.calls += usage.calls;
            state.usage.inputTokens += usage.inputTokens;
            state.usage.outputTokens += usage.outputTokens;
          }
        } catch {
          // ignore
        }
        send(204);
      });
      return;
    }
    send(404);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    get callbacks() {
      return state.callbacks;
    },
    usage: state.usage,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// ---------------------------------------------------------------------------------------------------------------

async function depth(sqs: SQSClient, url: string): Promise<{ waiting: number; inFlight: number }> {
  const r = await sqs.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible"] }));
  return { waiting: Number(r.Attributes?.ApproximateNumberOfMessages ?? 0), inFlight: Number(r.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0) };
}

async function createQueue(sqs: SQSClient, name: string, attributes: Record<string, string> = {}): Promise<string> {
  await sqs.send(new CreateQueueCommand({ QueueName: name, Attributes: attributes }));
  return (await sqs.send(new GetQueueUrlCommand({ QueueName: name }))).QueueUrl!;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

async function main() {
  const endpoint = process.env.AWS_SQS_ENDPOINT;
  if (!endpoint) throw new Error("The load test runs against LocalStack only: set AWS_SQS_ENDPOINT in .env.");
  const region = process.env.AWS_REGION || "ap-southeast-1";
  const sqs = new SQSClient({ region, endpoint });

  const dlqUrl = await createQueue(sqs, `${QUEUE}-dlq`);
  const dlqArn = (await sqs.send(new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ["QueueArn"] }))).Attributes!.QueueArn!;
  const queueUrl = await createQueue(sqs, QUEUE, { RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: "5" }) });
  await Promise.all([sqs.send(new PurgeQueueCommand({ QueueUrl: queueUrl })), sqs.send(new PurgeQueueCommand({ QueueUrl: dlqUrl }))]).catch(() => undefined);

  const caseId = `loadtest-${randomUUID()}`;
  const docs = buildCase(caseId, DOCUMENTS);
  const api = await startFakeApi(caseId, docs);

  // graphify's config is read on import: point it at the load-test queue and the fake API first.
  process.env.GRAPHIFY_EVENTS_QUEUE_URL = queueUrl;
  process.env.GRAPHIFY_EVENTS_DLQ_URL = dlqUrl;
  process.env.ILOVELAWYER_API_URL = api.url;
  process.env.GRAPHIFY_BATCH_ENABLED = "false";
  // Two log lines per document would bury the progress; warnings and errors still show.
  process.env.LOG_LEVEL = process.env.LOG_LEVEL || "warn";
  if (!USE_LLM) process.env.GRAPHIFY_LLM_ENABLED = "false";

  const { default: prisma } = await import("../src/lib/prisma");
  const { connectRedis, disconnectRedis } = await import("../src/lib/redis");
  const { default: GraphifyEventsQueue } = await import("../src/queues/graphify-events.queue");
  const { default: CaseRebuildQueue } = await import("../src/queues/case-rebuild.queue");
  const { default: GraphDocumentRepo } = await import("../src/repositories/graph-document.repository");
  const { GRAPHIFY_LLM_ENABLED } = await import("../src/config");
  if (USE_LLM && !GRAPHIFY_LLM_ENABLED) throw new Error("--llm needs OPENAI_API_KEY in .env");

  console.log(`Load test: ${DOCUMENTS} documents in case ${caseId}, ${USE_LLM ? "luna reading every document" : "free links only (no OpenAI)"}.`);
  await connectRedis();

  // An interrupted run leaves its case behind: clear those first.
  const leftovers = new Set([
    ...(await prisma.graphDocument.findMany({ where: { caseId: { startsWith: "loadtest-" } }, distinct: ["caseId"], select: { caseId: true } })),
    ...(await prisma.caseBuild.findMany({ where: { caseId: { startsWith: "loadtest-" } }, distinct: ["caseId"], select: { caseId: true } })),
  ].map((r) => r.caseId));
  for (const old of leftovers) await GraphDocumentRepo.deleteCase(old);
  if (leftovers.size) console.log(`Removed ${leftovers.size} case(s) left by an earlier, interrupted load test.`);

  // Send every document.ready, 10 to a request.
  const sendStart = Date.now();
  for (let i = 0; i < docs.length; i += 10) {
    const batch = docs.slice(i, i + 10);
    await sqs.send(
      new SendMessageBatchCommand({
        QueueUrl: queueUrl,
        Entries: batch.map((d, n) => ({
          Id: String(n),
          MessageBody: JSON.stringify({ type: "document.ready", eventId: randomUUID(), documentId: d.id, caseId, occurredAt: new Date().toISOString() }),
        })),
      }),
    );
  }
  console.log(`Sent ${docs.length} events in ${seconds(Date.now() - sendStart)}.`);

  const start = Date.now();
  GraphifyEventsQueue.start();
  CaseRebuildQueue.start();

  let linked = 0;
  let lastLinkedAt = start;
  let dead = 0;
  for (;;) {
    await sleep(5000);
    const now = await prisma.graphDocument.count({ where: { caseId } });
    if (now !== linked) lastLinkedAt = Date.now();
    linked = now;
    const q = await depth(sqs, queueUrl);
    const d = await depth(sqs, dlqUrl);
    dead = d.waiting + d.inFlight;
    const elapsed = Date.now() - start;
    console.log(`  ${seconds(elapsed).padStart(8)}  linked ${linked}/${DOCUMENTS}  (${(linked / (elapsed / 1000)).toFixed(1)}/s)  queue ${q.waiting} waiting, ${q.inFlight} in flight  dead letters ${dead}`);
    if ((linked >= DOCUMENTS || linked + dead >= DOCUMENTS) && q.waiting === 0 && q.inFlight === 0) break;
    if (elapsed > TIMEOUT_MS) {
      console.log("Timed out.");
      break;
    }
  }
  const ingestMs = lastLinkedAt - start;
  await GraphifyEventsQueue.stop();

  // The rebuild runs once the case has been quiet for 20 s.
  console.log("Waiting for the case rebuild...");
  let build: { status: string; startedAt: Date; finishedAt: Date | null } | null = null;
  const rebuildDeadline = Date.now() + 10 * 60_000;
  while (Date.now() < rebuildDeadline) {
    build = await prisma.caseBuild.findFirst({ where: { caseId, startedAt: { gte: new Date(lastLinkedAt) } }, orderBy: { version: "desc" }, select: { status: true, startedAt: true, finishedAt: true } });
    if (build && build.status !== "RUNNING" && build.status !== "PENDING") break;
    await sleep(3000);
  }
  await CaseRebuildQueue.stop();

  const [edges, groups, labelled] = await Promise.all([
    prisma.documentEdge.groupBy({ by: ["kind"], where: { caseId }, _count: { _all: true } }),
    prisma.community.count({ where: { caseId } }),
    prisma.community.count({ where: { caseId, label: { not: null } } }),
  ]);
  const rebuildMs = build?.finishedAt ? build.finishedAt.getTime() - build.startedAt.getTime() : null;
  const cost = (api.usage.inputTokens * PRICE.input + api.usage.outputTokens * PRICE.output) / 1_000_000;

  console.log("\nResults");
  console.log(`  documents linked     ${linked}/${DOCUMENTS} in ${seconds(ingestMs)} (${(linked / (ingestMs / 1000)).toFixed(1)} per second)`);
  console.log(`  dead letters         ${dead}`);
  console.log(`  case rebuild         ${build ? `${build.status}${rebuildMs !== null ? ` in ${seconds(rebuildMs)}` : ""}` : "did not run"}`);
  console.log(`  links                ${edges.map((e) => `${e.kind} ${e._count._all}`).join(", ") || "none"}`);
  console.log(`  groups               ${groups} (${labelled} named)`);
  console.log(`  callbacks to the API ${api.callbacks}`);
  if (USE_LLM) {
    console.log(`  luna                 ${api.usage.calls} calls, ${api.usage.inputTokens} in / ${api.usage.outputTokens} out tokens`);
    console.log(`  cost of the case     $${cost.toFixed(4)} at $${PRICE.input}/$${PRICE.output} per million tokens (direct; the Batch API is half)`);
  }

  const failures: string[] = [];
  if (linked < DOCUMENTS) failures.push(`${DOCUMENTS - linked} document(s) not linked`);
  if (dead) failures.push(`${dead} dead letter(s)`);
  if (build?.status !== "SUCCEEDED") failures.push("the case rebuild did not succeed");
  if (USE_LLM && BUDGET !== undefined && cost > BUDGET) failures.push(`cost $${cost.toFixed(4)} is over the $${BUDGET} budget`);

  if (!KEEP) {
    await GraphDocumentRepo.deleteCase(caseId);
    const left = await prisma.graphDocument.count({ where: { caseId } });
    console.log(`  clean-up             case deleted, ${left} document row(s) left`);
    if (left) failures.push("the case wasn't fully deleted");
  } else {
    console.log(`  kept                 case ${caseId} (delete it with a case.deleted event, or rerun without --keep)`);
  }

  await Promise.all([sqs.send(new DeleteQueueCommand({ QueueUrl: queueUrl })), sqs.send(new DeleteQueueCommand({ QueueUrl: dlqUrl }))]).catch(() => undefined);
  await api.close();
  await disconnectRedis();
  await prisma.$disconnect();

  console.log(failures.length ? `\nFAIL: ${failures.join("; ")}` : "\nPASS");
  process.exitCode = failures.length ? 1 : 0;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});

import { expect } from "chai";
import request from "supertest";
import app from "../src/app";
import EdgeRepo from "../src/repositories/edge.repository";
import GraphDocumentRepo from "../src/repositories/graph-document.repository";
import { restoreAll, stub } from "./support/stub";
import CommunityRepo, { CaseBuildRepo } from "../src/repositories/community.repository";
import EntityRepo from "../src/repositories/entity.repository";
import CaseRebuildQueue from "../src/queues/case-rebuild.queue";

const AUTH = "Bearer test-service-key";
const nodes = [
  { id: "a", name: "a.pdf", mimeType: null, communityId: "g1", pageRank: 1 },
  { id: "b", name: "b.pdf", mimeType: null, communityId: "g1", pageRank: 0.5 },
];
const edges = [{ id: "ab", sourceDocId: "a", targetDocId: "b", kind: "SIMILAR_CONTENT", weight: 0.9, confidence: 0.9, provenance: "INFERRED", reason: "Similar content", evidence: [] }];

describe("graph routes", () => {
  afterEach(restoreAll);

  beforeEach(() => {
    stub(GraphDocumentRepo, "listActiveNodes", async () => nodes);
    stub(CommunityRepo, "listLabels", async () => [{ id: "g1", label: "Deposit", memberIds: ["a", "b"] }]);
    stub(EntityRepo, "topEntitiesByDocument", async () => new Map([["a", [{ id: "e1", type: "PERSON", name: "Maria Reyes" }]]]));
    stub(CaseBuildRepo, "lastSucceeded", async () => ({ version: 3, readySetFingerprint: "x", finishedAt: new Date("2026-12-09T00:00:00Z") }));
    stub(CaseRebuildQueue, "schedule", async () => undefined);
  });

  it("needs the service key", async () => {
    expect((await request(app).get("/v1/cases/c1/graph")).status).to.equal(401);
  });

  it("returns the case graph and passes the filters on", async () => {
    const listed = stub(EdgeRepo, "listVisible", async () => edges);
    const res = await request(app).get("/v1/cases/c1/graph?kinds=DUPLICATE,SIMILAR_CONTENT&minConfidence=0.5").set("Authorization", AUTH);
    expect(res.status).to.equal(200);
    expect(res.body.edges).to.have.length(1);
    expect(res.body.attributes.communities).to.deep.equal([{ id: "g1", label: "Deposit", size: 2 }]);
    expect(res.body.attributes.build).to.deep.equal({ version: 3, finishedAt: "2026-12-09T00:00:00.000Z" });
    expect(res.body.nodes[0].attributes).to.deep.include({ community: "g1", pageRank: 1, entities: [{ id: "e1", type: "PERSON", name: "Maria Reyes" }] });
    expect(listed.calls[0]).to.deep.equal(["c1", { kinds: ["DUPLICATE", "SIMILAR_CONTENT"], minConfidence: 0.5 }]);
  });

  it("rejects an unknown link kind or a bad depth", async () => {
    expect((await request(app).get("/v1/cases/c1/graph?kinds=CONTRADICTS").set("Authorization", AUTH)).status).to.equal(400);
    expect((await request(app).get("/v1/cases/c1/documents/a/local-graph?depth=9").set("Authorization", AUTH)).status).to.equal(400);
  });

  it("returns a local graph centred on the document", async () => {
    stub(EdgeRepo, "listVisible", async () => edges);
    const res = await request(app).get("/v1/cases/c1/documents/a/local-graph?depth=2").set("Authorization", AUTH);
    expect(res.status).to.equal(200);
    expect(res.body.attributes).to.include({ centerId: "a", depth: 2 });
  });

  it("answers 404 for a document not in the case's graph", async () => {
    stub(EdgeRepo, "listVisible", async () => edges);
    const res = await request(app).get("/v1/cases/c1/documents/zz/connections").set("Authorization", AUTH);
    expect(res.status).to.equal(404);
  });

  it("lists a document's connections", async () => {
    stub(EdgeRepo, "listVisible", async () => edges);
    const res = await request(app).get("/v1/cases/c1/documents/a/connections").set("Authorization", AUTH);
    expect(res.status).to.equal(200);
    expect(res.body.connections[0].document.id).to.equal("b");
  });

  it("hides a link in the case, and 404s for a link in another case", async () => {
    const hidden = stub(EdgeRepo, "setHidden", async (caseId: string) => caseId === "c1");
    const scheduled = stub(CaseRebuildQueue, "schedule", async () => undefined);
    const ok = await request(app).patch("/v1/cases/c1/edges/ab").set("Authorization", AUTH).send({ hidden: true });
    expect(ok.status).to.equal(200);
    expect(hidden.calls[0]).to.deep.equal(["c1", "ab", true]);
    expect(scheduled.calls[0]).to.deep.equal(["c1"]);
    expect((await request(app).patch("/v1/cases/c2/edges/ab").set("Authorization", AUTH).send({ hidden: true })).status).to.equal(404);
    expect((await request(app).patch("/v1/cases/c1/edges/ab").set("Authorization", AUTH).send({})).status).to.equal(400);
  });

  it("schedules a rebuild now", async () => {
    const scheduled = stub(CaseRebuildQueue, "schedule", async () => undefined);
    const res = await request(app).post("/v1/cases/c1/rebuild").set("Authorization", AUTH);
    expect(res.status).to.equal(202);
    expect(scheduled.calls[0]).to.deep.equal(["c1", 0]);
  });
});

import { expect } from "chai";
import ApiClient from "../src/lib/api-client";
import Llm from "../src/lib/llm";
import { rebuildSchedule } from "../src/lib/redis";
import CommunityRepo, { CaseBuildRepo } from "../src/repositories/community.repository";
import EdgeRepo from "../src/repositories/edge.repository";
import EntityRepo from "../src/repositories/entity.repository";
import GraphDocumentRepo from "../src/repositories/graph-document.repository";
import CaseBuildSvc from "../src/services/case-build.service";
import CommunityLabelSvc, { cleanLabel, labelPrompt } from "../src/services/community-label.service";
import { restoreAll, stub } from "./support/stub";
import { stubUsageReports } from "./support/usage";

const usage = { model: "gpt-5.6-luna", calls: 1, inputTokens: 300, outputTokens: 20, cachedInputTokens: 0 };
const edge = (id: string, s: string, t: string) => ({ id, sourceDocId: s, targetDocId: t, kind: "SHARES_ENTITY" as const, weight: 0.9, confidence: 0.9, provenance: "EXTRACTED", reason: "r", evidence: [] });

function stubBuild(labelable = true, lastFingerprint: string | null = null) {
  const locked = stub(rebuildSchedule, "lock", async () => true);
  const unlocked = stub(rebuildSchedule, "unlock", async () => undefined);
  stub(rebuildSchedule, "schedule", async () => undefined);
  stub(GraphDocumentRepo, "listForBuild", async () => [
    { id: "a", name: "Lease.pdf", labelable },
    { id: "b", name: "Deposit receipt.pdf", labelable },
    { id: "c", name: "Photo.jpg", labelable: true },
  ]);
  stub(EdgeRepo, "listVisible", async () => [edge("ab", "a", "b")]);
  stub(CaseBuildRepo, "lastSucceeded", async () => (lastFingerprint ? { version: 1, readySetFingerprint: lastFingerprint, finishedAt: new Date() } : null));
  const started = stub(CaseBuildRepo, "start", async () => ({ id: "build1", version: 2 }));
  const finished = stub(CaseBuildRepo, "finish", async () => undefined);
  stub(CommunityRepo, "listForCase", async () => []);
  const saved = stub(CommunityRepo, "saveBuild", async () => undefined);
  stub(EntityRepo, "caseMentions", async () => ({
    entities: [{ id: "e1", type: "PERSON" as const, canonicalName: "Maria Reyes" }],
    mentions: [
      { entityId: "e1", documentId: "a", role: null, page: 1, quote: "q" },
      { entityId: "e1", documentId: "b", role: null, page: 1, quote: "q" },
    ],
  }));
  const notified = stub(ApiClient, "graphUpdated", async () => undefined);
  const reports = stubUsageReports();
  return { locked, unlocked, started, finished, saved, notified, reports };
}

describe("case build", () => {
  afterEach(restoreAll);

  it("groups, names the new group with luna, saves, and reports the tokens as group naming", async () => {
    const s = stubBuild();
    const llm = stub(Llm, "structured", async () => ({ parsed: { labels: [{ group: 0, label: "Deposit" }] }, usage }));
    expect(await CaseBuildSvc.rebuild("c1")).to.equal("built");
    expect((llm.calls[0][0] as { user: string }).user).to.contain("file: Lease.pdf").and.contain("shared: Maria Reyes");
    const [caseId, ids, result, labels] = s.saved.calls[0] as [string, string[], { communities: { memberIds: string[] }[] }, string[]];
    expect(caseId).to.equal("c1");
    expect(ids).to.deep.equal(["a", "b", "c"]);
    expect(result.communities.map((c) => c.memberIds)).to.deep.equal([["a", "b"]]);
    expect(labels).to.deep.equal(["Deposit"]);
    expect(s.finished.calls[0].slice(0, 2)).to.deep.equal(["build1", "SUCCEEDED"]);
    expect(s.notified.calls[0][2]).to.include({ purpose: "clusters", inputTokens: 300 });
    expect(s.unlocked.calls).to.have.length(1);
  });

  it("sends the naming tokens with an id, and still reports them when the build fails to save", async () => {
    const s = stubBuild();
    stub(Llm, "structured", async () => ({ parsed: { labels: [{ group: 0, label: "Deposit" }] }, usage }));
    stub(CommunityRepo, "saveBuild", async () => {
      throw new Error("database down");
    });
    let failed = false;
    await CaseBuildSvc.rebuild("c1").catch(() => (failed = true));
    expect(failed).to.equal(true);
    expect(s.finished.calls[0].slice(0, 2)).to.deep.equal(["build1", "FAILED"]);
    expect(s.reports.created.calls[0][3]).to.include({ purpose: "clusters", inputTokens: 300 });
    // The case's tenant comes from graphify's copy of its documents.
    expect(s.notified.calls[0][3]).to.deep.equal({ usageId: "u1", tenantCode: "PH" });
  });

  it("doesn't send a group to luna unless luna may read all of its documents", async () => {
    const s = stubBuild(false);
    const llm = stub(Llm, "structured", async () => ({ parsed: { labels: [] }, usage }));
    await CaseBuildSvc.rebuild("c1");
    expect(llm.calls).to.have.length(0);
    expect(s.saved.calls[0][3]).to.deep.equal([null]);
    expect(s.notified.calls[0][2]).to.equal(undefined);
  });

  it("skips a rebuild when nothing it depends on changed", async () => {
    const first = stubBuild();
    stub(Llm, "structured", async () => ({ parsed: { labels: [] }, usage }));
    await CaseBuildSvc.rebuild("c1");
    const fingerprint = first.started.calls[0][1] as string;
    restoreAll();
    const s = stubBuild(true, fingerprint);
    expect(await CaseBuildSvc.rebuild("c1")).to.equal("unchanged");
    expect(s.started.calls).to.have.length(0);
  });

  it("waits and tries again when another worker is building the case", async () => {
    stubBuild();
    stub(rebuildSchedule, "lock", async () => false);
    const again = stub(rebuildSchedule, "schedule", async () => undefined);
    expect(await CaseBuildSvc.rebuild("c1")).to.equal("busy");
    expect(again.calls[0]).to.deep.equal(["c1", 5000]);
  });

  it("marks the build FAILED and lets go of the case when saving fails", async () => {
    const s = stubBuild();
    stub(Llm, "structured", async () => ({ parsed: { labels: [] }, usage }));
    stub(CommunityRepo, "saveBuild", async () => {
      throw new Error("db down");
    });
    let failed = false;
    await CaseBuildSvc.rebuild("c1").catch(() => (failed = true));
    expect(failed).to.equal(true);
    expect(s.finished.calls[0][1]).to.equal("FAILED");
    expect(s.unlocked.calls).to.have.length(1);
  });
});

describe("group names", () => {
  afterEach(restoreAll);

  it("keeps short one-line names and drops anything else", () => {
    expect(cleanLabel(' "Damage and repairs." ')).to.equal("Damage and repairs");
    expect(cleanLabel("")).to.equal(null);
    expect(cleanLabel("x".repeat(41))).to.equal(null);
  });

  it("escapes file names in the prompt", () => {
    expect(labelPrompt([{ fileNames: ["<group>evil.pdf"], sharedNames: [] }])).to.contain("&lt;group&gt;evil.pdf");
  });

  it("ignores answers for groups that weren't asked about", async () => {
    stub(Llm, "structured", async () => ({ parsed: { labels: [{ group: 0, label: "Deposit" }, { group: 5, label: "Nope" }] }, usage }));
    const { labels } = await CommunityLabelSvc.label([{ fileNames: ["a"], sharedNames: [] }, { fileNames: ["b"], sharedNames: [] }]);
    expect(labels).to.deep.equal(["Deposit", null]);
  });
});

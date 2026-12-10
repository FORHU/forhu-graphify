import { expect } from "chai";
import { buildFingerprint, clusterCase, seededRng } from "../src/services/case-cluster";

// Two tight triangles joined by one weak link, plus a document with no links.
const docs = ["a1", "a2", "a3", "b1", "b2", "b3", "lonely"];
const e = (s: string, t: string, weight = 1) => ({ sourceDocId: s, targetDocId: t, weight });
const edges = [e("a1", "a2"), e("a2", "a3"), e("a1", "a3"), e("b1", "b2"), e("b2", "b3"), e("b1", "b3"), e("a3", "b1", 0.1)];

describe("case clustering", () => {
  it("finds the two groups and leaves the unlinked document out", () => {
    const r = clusterCase("case1", docs, edges, []);
    expect(r.communities.map((c) => c.memberIds)).to.deep.equal([["a1", "a2", "a3"], ["b1", "b2", "b3"]]);
    expect(r.communityOf.has("lonely")).to.equal(false);
    expect(r.communities.every((c) => c.id === null && c.needsLabel)).to.equal(true);
  });

  it("gives the same groups every time for the same case", () => {
    const a = clusterCase("case1", docs, edges, []);
    const b = clusterCase("case1", [...docs].reverse(), [...edges].reverse(), []);
    expect(b.communities.map((c) => c.memberIds)).to.deep.equal(a.communities.map((c) => c.memberIds));
    expect(seededRng("x")()).to.equal(seededRng("x")());
  });

  it("ranks the bridging documents highest and the unlinked one at 0", () => {
    const { pageRank } = clusterCase("case1", docs, edges, []);
    expect(Math.max(...pageRank.values())).to.equal(1);
    expect(pageRank.get("lonely")).to.equal(0);
    expect(pageRank.get("a3")!).to.be.greaterThan(pageRank.get("a2")!);
  });

  it("adds up several links between one pair", () => {
    const r = clusterCase("c", ["x", "y"], [e("x", "y", 0.5), e("y", "x", 0.4)], []);
    expect(r.communities).to.have.length(1);
  });

  it("keeps a group's id and name while its members stay the same, and renames it when they change a lot", () => {
    const previous = [
      { id: "old-a", label: "Deposit", memberIds: ["a1", "a2", "a3"] },
      { id: "old-b", label: "Repairs", memberIds: ["b1", "b2", "x", "y"] },
      { id: "gone", label: "Old", memberIds: ["z1", "z2"] },
    ];
    const r = clusterCase("case1", docs, edges, previous);
    expect(r.communities[0]).to.deep.equal({ id: "old-a", memberIds: ["a1", "a2", "a3"], label: "Deposit", needsLabel: false });
    // b1..b3 against b1, b2, x, y: 2 of 5 shared is below 0.5, so it's a new group.
    expect(r.communities[1]).to.include({ id: null, label: null, needsLabel: true });
  });

  it("keeps the id but asks for a new name when half the group changed", () => {
    const r = clusterCase("case1", docs, edges, [{ id: "old-b", label: "Repairs", memberIds: ["b1", "b2", "b3", "x"] }]);
    expect(r.communities[1]).to.include({ id: "old-b", label: null, needsLabel: true });
  });

  it("makes no groups for a case without links", () => {
    const r = clusterCase("c", ["x", "y"], [], []);
    expect(r.communities).to.deep.equal([]);
    expect([...r.pageRank.values()]).to.deep.equal([0, 0]);
  });

  it("fingerprints the same input the same way, in any order", () => {
    const withIds = edges.map((x, i) => ({ ...x, id: `e${i}` }));
    expect(buildFingerprint(docs, withIds, ["a1"])).to.equal(buildFingerprint([...docs].reverse(), [...withIds].reverse(), ["a1"]));
    expect(buildFingerprint(docs, withIds, ["a1"])).to.not.equal(buildFingerprint(docs, withIds, []));
  });
});

import { expect } from "chai";
import { EdgeRow } from "../src/repositories/edge.repository";
import { connectionsOf, localNodes, toSerializedGraph } from "../src/services/graph-shape";

const node = (id: string) => ({ id, name: `${id}.pdf`, mimeType: "application/pdf" });
const edge = (id: string, s: string, t: string, weight = 0.9, kind: EdgeRow["kind"] = "SIMILAR_CONTENT"): EdgeRow => ({
  id, sourceDocId: s, targetDocId: t, kind, weight, confidence: weight, provenance: "INFERRED", reason: "Similar content", evidence: [],
});

// a - b - c - d, plus e alone; x is not an active node (archived).
const nodes = ["a", "b", "c", "d", "e"].map(node);
const edges = [edge("ab", "a", "b"), edge("bc", "b", "c", 0.85), edge("cd", "c", "d"), edge("ax", "a", "x")];

describe("graph shaping", () => {
  it("exports graphology's format and drops links to documents not in the graph", () => {
    const g = toSerializedGraph("case1", nodes, edges);
    expect(g.options).to.deep.equal({ type: "undirected", multi: true, allowSelfLoops: false });
    expect(g.attributes).to.include({ caseId: "case1", documentCount: 5, linkCount: 3 });
    expect(g.edges.map((e) => e.key)).to.deep.equal(["ab", "bc", "cd"]);
    expect(g.nodes.find((n) => n.key === "b")!.attributes.degree).to.equal(2);
    expect(g.nodes.find((n) => n.key === "e")!.attributes.degree).to.equal(0);
  });

  it("counts a pair linked twice as one neighbour", () => {
    const g = toSerializedGraph("case1", nodes, [edge("ab", "a", "b"), edge("ab2", "a", "b", 1, "DUPLICATE")]);
    expect(g.nodes.find((n) => n.key === "a")!.attributes.degree).to.equal(1);
    expect(g.attributes.linkCount).to.equal(2);
  });

  it("takes the local graph to the requested depth", () => {
    expect(localNodes("a", nodes, edges, 1).map((n) => n.id)).to.deep.equal(["a", "b"]);
    expect(localNodes("a", nodes, edges, 2).map((n) => n.id)).to.deep.equal(["a", "b", "c"]);
    expect(localNodes("e", nodes, edges, 3).map((n) => n.id)).to.deep.equal(["e"]);
  });

  it("groups a document's links by the other document, strongest first", () => {
    const list = connectionsOf("b", nodes, [...edges, edge("ab2", "a", "b", 0.95, "VERSION_OF")], 10);
    expect(list.map((c) => c.document.id)).to.deep.equal(["a", "c"]);
    expect(list[0].links.map((l) => l.kind)).to.deep.equal(["SIMILAR_CONTENT", "VERSION_OF"]);
    expect(list[0].strength).to.equal(0.95);
    expect(connectionsOf("b", nodes, edges, 1)).to.have.length(1);
  });
});

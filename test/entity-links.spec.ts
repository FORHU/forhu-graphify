import { expect } from "chai";
import { CaseEntity, CaseMention, computeEntityLinks, idf } from "../src/services/entity-links";

const entity = (id: string, type: CaseEntity["type"], canonicalName = id): CaseEntity => ({ id, type, canonicalName });
const mention = (entityId: string, documentId: string, role: CaseMention["role"] = null): CaseMention => ({ entityId, documentId, role, page: 1, quote: `${entityId} in ${documentId}` });
const docs = ["a", "b", "c", "d", "e", "f"];

describe("entity links", () => {
  it("weights rare names more than common ones", () => {
    expect(idf(1, 6)).to.be.greaterThan(idf(5, 6));
  });

  it("links documents that name the same person, with the shared names as the reason and quotes as evidence", () => {
    const { links } = computeEntityLinks([entity("reyes", "PERSON", "Maria Reyes"), entity("acme", "ORGANIZATION", "Acme Ltd")], [mention("reyes", "a"), mention("reyes", "b"), mention("acme", "a"), mention("acme", "b")], docs);
    expect(links).to.have.length(1);
    expect(links[0]).to.include({ sourceDocId: "a", targetDocId: "b", kind: "SHARES_ENTITY", provenance: "EXTRACTED" });
    expect(links[0].reason).to.match(/^Both mention (Maria Reyes and Acme Ltd|Acme Ltd and Maria Reyes)$/);
    expect(links[0].evidence.map((e) => e.documentId)).to.have.members(["a", "b", "a", "b"]);
  });

  it("drops a name that's in nearly every document when it's all two documents share", () => {
    const everywhere = docs.map((d) => mention("client", d));
    const { links, stats } = computeEntityLinks([entity("client", "PERSON")], everywhere, docs);
    expect(links).to.deep.equal([]);
    expect(stats.get("client")).to.include({ documentCount: 6 });
  });

  it("doesn't link on a date alone", () => {
    const { links } = computeEntityLinks([entity("d1", "DATE")], [mention("d1", "a"), mention("d1", "b")], docs);
    expect(links).to.deep.equal([]);
  });

  it("links a document citing an identifier to the document that carries it", () => {
    const { links } = computeEntityLinks([entity("inv", "DOCUMENT_REF", "invoice 4471")], [mention("inv", "a", "CITED"), mention("inv", "b", "SELF")], docs);
    expect(links[0]).to.include({ kind: "REFERENCES", reason: "One refers to invoice 4471, which the other is" });
    expect(links[0].evidence.find((e) => e.documentId === "a")!.role).to.equal("CITED");
  });

  it("links two documents citing the same identifier as sharing it", () => {
    const { links } = computeEntityLinks([entity("inv", "DOCUMENT_REF", "invoice 4471")], [mention("inv", "a", "CITED"), mention("inv", "b", "CITED")], docs);
    expect(links[0].kind).to.equal("SHARES_ENTITY");
  });

  it("links documents describing the same event", () => {
    const { links } = computeEntityLinks([entity("visit", "EVENT", "the check-out visit")], [mention("visit", "a"), mention("visit", "c")], docs);
    expect(links[0]).to.include({ kind: "SAME_EVENT", provenance: "INFERRED", reason: "Both describe the check-out visit" });
  });

  it("leaves archived documents out, and counts only active ones", () => {
    const { links, stats } = computeEntityLinks([entity("reyes", "PERSON")], [mention("reyes", "a"), mention("reyes", "z")], ["a", "b"]);
    expect(links).to.deep.equal([]);
    expect(stats.get("reyes")!.documentCount).to.equal(1);
  });
});

import { expect } from "chai";
import { computeFreeLinks, linkFor, orderedPair } from "../src/services/free-links";

const doc = { id: "b", name: "Lease.pdf", contentHash: "h1", simhash: 0n };

describe("free links", () => {
  it("marks the same content an exact duplicate", () => {
    const link = linkFor(doc, { id: "a", name: "x.pdf", contentHash: "h1", simhash: 0n });
    expect(link).to.include({ kind: "DUPLICATE", provenance: "EXTRACTED", confidence: 1, reason: "Same content" });
  });

  it("marks a near-copy an inferred duplicate", () => {
    const link = linkFor(doc, { id: "a", name: "x.pdf", contentHash: "h2", simhash: 3n });
    expect(link).to.include({ kind: "DUPLICATE", provenance: "INFERRED", reason: "Nearly the same text" });
    expect(link!.confidence).to.be.closeTo(1 - 2 / 64, 0.001);
  });

  it("marks close content with a look-alike name a version", () => {
    const link = linkFor(doc, { id: "a", name: "Lease v2 signed.pdf", contentHash: "h2", simhash: 0xffffn, similarity: 0.93 });
    expect(link).to.include({ kind: "VERSION_OF", provenance: "INFERRED" });
  });

  it("marks close content with an unrelated name similar, not a version", () => {
    const link = linkFor(doc, { id: "a", name: "Invoice.pdf", contentHash: "h2", simhash: 0xffffn, similarity: 0.93 });
    expect(link).to.include({ kind: "SIMILAR_CONTENT", reason: "Similar content" });
  });

  it("links nothing below the similarity threshold or without a centroid", () => {
    expect(linkFor(doc, { id: "a", name: "Lease.pdf", contentHash: "h2", simhash: 0xffffn, similarity: 0.7 })).to.equal(null);
    expect(linkFor(doc, { id: "a", name: "Lease.pdf", contentHash: "h2", simhash: 0xffffn })).to.equal(null);
  });

  it("stores each pair once with the smaller id first, and skips the document itself", () => {
    expect(orderedPair("b", "a")).to.deep.equal(["a", "b"]);
    const links = computeFreeLinks(doc, [
      { id: "a", name: "x", contentHash: "h1", simhash: null },
      { id: "c", name: "y", contentHash: "h1", simhash: null },
      { id: "b", name: "Lease.pdf", contentHash: "h1", simhash: 0n },
    ]);
    expect(links.map((l) => [l.sourceDocId, l.targetDocId])).to.deep.equal([["a", "b"], ["b", "c"]]);
  });
});

describe("email threads", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { threadKeyOf } = require("../src/utils/text-fingerprint");

  it("keys an email on its subject without reply prefixes", () => {
    expect(threadKeyOf("From: a@x.com\nTo: b@y.com\nSubject: RE: Fwd: Deposit refund for Flat 2\n\nHi")).to.equal("deposit refund for flat 2");
    expect(threadKeyOf("From: a@x.com\nSubject: Deposit refund for Flat 2")).to.equal("deposit refund for flat 2");
  });

  it("ignores text that isn't an email, and subjects too short to mean much", () => {
    expect(threadKeyOf("Subject: Deposit refund for Flat 2")).to.equal(null);
    expect(threadKeyOf("From: a@x.com\nSubject: Re: hi")).to.equal(null);
  });

  it("links two emails of one thread, besides any other link", () => {
    const links = computeFreeLinks({ ...doc, threadKey: "deposit refund" }, [{ id: "a", name: "x", contentHash: "h1", simhash: null, threadKey: "deposit refund" }]);
    expect(links.map((l) => l.kind)).to.deep.equal(["DUPLICATE", "SAME_THREAD"]);
  });
});

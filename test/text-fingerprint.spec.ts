import { expect } from "chai";
import { hammingDistance, normalizeText, sha256Hex, simhash64, titleStem, titlesLookAlike } from "../src/utils/text-fingerprint";

const LEASE = Array.from({ length: 60 }, (_, i) => `The tenant shall pay rent of clause ${i} to the landlord on the first day of each month.`).join(" ");

describe("text fingerprint", () => {
  it("normalises spacing, case and punctuation away", () => {
    expect(normalizeText("Hello,\n\n  WORLD!  ")).to.equal("hello world");
    expect(sha256Hex(normalizeText("A  b\nc"))).to.equal(sha256Hex(normalizeText("a b c")));
  });

  it("gives identical text the same simhash and a small edit a close one", () => {
    const a = simhash64(normalizeText(LEASE))!;
    const b = simhash64(normalizeText(LEASE.replace("clause 30", "clause thirty")))!;
    expect(simhash64(normalizeText(LEASE))).to.equal(a);
    expect(hammingDistance(a, b)).to.be.at.most(3);
  });

  it("gives unrelated text a distant simhash", () => {
    const other = Array.from({ length: 60 }, (_, i) => `Invoice ${i} for consulting services rendered by the vendor in March.`).join(" ");
    expect(hammingDistance(simhash64(normalizeText(LEASE))!, simhash64(normalizeText(other))!)).to.be.greaterThan(10);
  });

  it("returns a signed 64-bit simhash, and null for empty text", () => {
    const h = simhash64("some words here")!;
    expect(h >= -(1n << 63n) && h < 1n << 63n).to.equal(true);
    expect(simhash64("")).to.equal(null);
  });

  it("counts differing bits, including the sign bit", () => {
    expect(hammingDistance(0n, 0n)).to.equal(0);
    expect(hammingDistance(0n, 7n)).to.equal(3);
    expect(hammingDistance(-1n, 0n)).to.equal(64);
  });

  it("reduces file names to a version-free stem", () => {
    expect(titleStem("Lease_v2 (signed).pdf")).to.equal("lease");
    expect(titleStem("lease final.docx")).to.equal("lease");
    expect(titlesLookAlike("Employment contract draft.docx", "Employment Contract 2026 signed.pdf")).to.equal(true);
    expect(titlesLookAlike("Lease.pdf", "Invoice.pdf")).to.equal(false);
    expect(titlesLookAlike("v2.pdf", "final.pdf")).to.equal(false);
  });
});

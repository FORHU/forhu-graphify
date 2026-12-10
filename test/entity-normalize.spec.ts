import { expect } from "chai";
import { amountKey, dateKey, identifierKey, normalizedKey } from "../src/utils/entity-normalize";
import { jaroWinkler } from "../src/utils/jaro-winkler";

describe("entity keys", () => {
  it("drops titles from people and company suffixes from organisations", () => {
    expect(normalizedKey("PERSON", "Ms. Maria  Reyes", null)).to.equal("maria reyes");
    expect(normalizedKey("PERSON", "Atty. Juan Dela Cruz", null)).to.equal("juan dela cruz");
    expect(normalizedKey("ORGANIZATION", "Acme Holdings Ltd.", null)).to.equal("acme holdings");
    expect(normalizedKey("ORGANIZATION", "The Acme Holdings Limited", null)).to.equal("acme holdings");
  });

  it("puts amounts in one form, currency first", () => {
    expect(amountKey("£1,200")).to.equal("GBP 1200.00");
    expect(amountKey("GBP 1200.00")).to.equal("GBP 1200.00");
    expect(amountKey("PHP 15,000.5")).to.equal("PHP 15000.50");
    expect(amountKey("1200")).to.equal("? 1200.00");
    expect(amountKey("a deposit")).to.equal(null);
  });

  it("keeps only real ISO dates", () => {
    expect(dateKey("2026-03-14")).to.equal("2026-03-14");
    expect(dateKey("2026-03")).to.equal("2026-03");
    expect(dateKey("2026-13-01")).to.equal(null);
    expect(dateKey("14 March")).to.equal(null);
    expect(normalizedKey("DATE", "14 March", null)).to.equal(null);
  });

  it("keys identifiers on letters and digits, and needs a digit", () => {
    expect(identifierKey("INV-4471")).to.equal("INV4471");
    expect(identifierKey("inv 4471")).to.equal("INV4471");
    expect(identifierKey("Contract")).to.equal(null);
    expect(normalizedKey("DOCUMENT_REF", "invoice no. 4471", "4471")).to.equal("4471");
  });

  it("keys an event on its date and what happened", () => {
    expect(normalizedKey("EVENT", "Check-out visit", "2026-03-14")).to.equal("2026-03-14 check out visit");
    expect(normalizedKey("EVENT", "Check-out visit", null)).to.equal("check out visit");
  });
});

describe("Jaro-Winkler", () => {
  it("matches the textbook values", () => {
    expect(jaroWinkler("martha", "marhta")).to.be.closeTo(0.961, 0.001);
    expect(jaroWinkler("dwayne", "duane")).to.be.closeTo(0.84, 0.001);
    expect(jaroWinkler("same", "same")).to.equal(1);
    expect(jaroWinkler("", "x")).to.equal(0);
  });
});

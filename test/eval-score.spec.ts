import { expect } from "chai";
import { scoreLinks } from "../src/services/eval-score";

describe("eval scoring", () => {
  it("scores precision and recall per kind over labelled pairs only", () => {
    const labels = [
      { caseId: "c", a: "1", b: "2", kinds: ["SHARES_ENTITY"] },
      { caseId: "c", a: "1", b: "3", kinds: ["SHARES_ENTITY"] },
      { caseId: "c", a: "2", b: "3", kinds: [] },
    ];
    const found = [
      { caseId: "c", sourceDocId: "1", targetDocId: "2", kind: "SHARES_ENTITY" },
      { caseId: "c", sourceDocId: "2", targetDocId: "3", kind: "SHARES_ENTITY" },
      { caseId: "c", sourceDocId: "4", targetDocId: "5", kind: "SHARES_ENTITY" }, // unlabelled: ignored
    ];
    const [score] = scoreLinks(labels, found, ["SHARES_ENTITY"]);
    expect(score).to.deep.equal({ kind: "SHARES_ENTITY", truePositives: 1, falsePositives: 1, falseNegatives: 1, precision: 0.5, recall: 0.5 });
  });

  it("matches a pair whichever way round it is stored", () => {
    const [score] = scoreLinks([{ caseId: "c", a: "2", b: "1", kinds: ["REFERENCES"] }], [{ caseId: "c", sourceDocId: "1", targetDocId: "2", kind: "REFERENCES" }], ["REFERENCES"]);
    expect(score.recall).to.equal(1);
  });
});

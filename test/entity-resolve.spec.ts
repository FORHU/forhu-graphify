import { expect } from "chai";
import Llm from "../src/lib/llm";
import { finalTarget } from "../src/repositories/entity.repository";
import EntityResolveSvc, { KnownEntity, NewKey, compareKeys, newKeysOf, planResolution } from "../src/services/entity-resolve.service";
import { restoreAll, stub } from "./support/stub";

const known: KnownEntity[] = [
  { id: "e1", type: "PERSON", normalizedKey: "maria reyes", canonicalName: "Maria Reyes", aliases: ["m santos reyes"] },
  { id: "e2", type: "ORGANIZATION", normalizedKey: "acme holdings", canonicalName: "Acme Holdings Ltd", aliases: [] },
  { id: "e3", type: "AMOUNT", normalizedKey: "GBP 1200.00", canonicalName: "£1,200", aliases: [] },
  { id: "e4", type: "EVENT", normalizedKey: "2026-03-14 check out visit", canonicalName: "check-out visit", aliases: [] },
];
const key = (type: NewKey["type"], k: string, text = k): NewKey => ({ type, key: k, text, quote: `… ${text} …` });

describe("entity resolution", () => {
  afterEach(restoreAll);

  it("compares spellings: typo merges, an initial is asked, a different name is new", () => {
    expect(compareKeys("PERSON", "maria reyes", "maria reyez")).to.equal("merge");
    expect(compareKeys("PERSON", "m reyes", "maria reyes")).to.equal("ask");
    expect(compareKeys("PERSON", "juan dela cruz", "maria reyes")).to.equal(null);
    expect(compareKeys("EVENT", "2026-03-14 check out visit", "2026-03-14 check out inspection visit")).to.equal("merge");
    expect(compareKeys("EVENT", "2026-03-14 check out visit", "2026-03-15 check out visit")).to.equal(null);
  });

  it("matches exact keys and aliases, never across types, and never fuzzy-matches amounts", () => {
    const plan = planResolution([key("PERSON", "maria reyes"), key("PERSON", "m santos reyes"), key("ORGANIZATION", "maria reyes"), key("AMOUNT", "GBP 1201.00")], known);
    expect(plan.get("PERSON|maria reyes")).to.deep.equal({ kind: "match", target: { existing: "e1" } });
    expect(plan.get("PERSON|m santos reyes")).to.deep.equal({ kind: "match", target: { existing: "e1" } });
    expect(plan.get("ORGANIZATION|maria reyes")).to.deep.equal({ kind: "new" });
    expect(plan.get("AMOUNT|GBP 1201.00")).to.deep.equal({ kind: "new" });
  });

  it("lets a shorter spelling join a fuller one found in the same document", () => {
    const plan = planResolution([key("PERSON", "j cruz"), key("PERSON", "juan cruz")], []);
    expect(plan.get("PERSON|juan cruz")).to.deep.equal({ kind: "new" });
    expect(plan.get("PERSON|j cruz")).to.include({ kind: "ask" });
  });

  it("asks luna about close calls and merges only on yes", async () => {
    // "yes" for the M. Reyes pair, "unsure" for the rest, whatever order the pairs come in.
    const llm = stub(Llm, "structured", async (call: { user: string }) => ({
      parsed: {
        answers: [...call.user.matchAll(/<pair n="(\d+)"[^>]*>\nA: ([^\n]+)/g)].map((m) => ({ pair: Number(m[1]), same: m[2] === "M. Reyes" ? "yes" : "unsure" })),
      },
      usage: { model: "gpt-5.6-luna", calls: 1, inputTokens: 50, outputTokens: 5, cachedInputTokens: 0 },
    }));
    const { decisions, usage } = await EntityResolveSvc.resolve([key("PERSON", "m reyes", "M. Reyes"), key("ORGANIZATION", "acme holding group")], known);
    expect(llm.calls).to.have.length(1);
    expect((llm.calls[0][0] as { user: string }).user).to.contain('<pair n="1"');
    expect(decisions.get("PERSON|m reyes")).to.deep.equal({ kind: "match", target: { existing: "e1" } });
    expect(decisions.get("ORGANIZATION|acme holding group")).to.deep.equal({ kind: "new" });
    expect(usage.calls).to.equal(1);
  });

  it("makes no LLM call when nothing is close", async () => {
    const llm = stub(Llm, "structured", async () => {
      throw new Error("should not be called");
    });
    const { usage } = await EntityResolveSvc.resolve([key("PERSON", "maria reyes")], known);
    expect(llm.calls).to.have.length(0);
    expect(usage.calls).to.equal(0);
  });

  it("keeps the longest spelling of each key", () => {
    const keys = newKeysOf([
      { type: "PERSON", text: "Reyes", key: "maria reyes", role: null, chunkIndex: 0, page: 1, quote: "q1" },
      { type: "PERSON", text: "Maria Reyes", key: "maria reyes", role: null, chunkIndex: 1, page: 1, quote: "q2" },
    ]);
    expect(keys).to.deep.equal([{ type: "PERSON", key: "maria reyes", text: "Maria Reyes", quote: "q1" }]);
  });

  it("follows a key merged into another new key to the entity that gets created", () => {
    const decisions = new Map([
      ["PERSON|j cruz", { kind: "match" as const, target: { pending: "PERSON|juan cruz" } }],
      ["PERSON|juan cruz", { kind: "new" as const }],
      ["PERSON|m reyes", { kind: "match" as const, target: { existing: "e1" } }],
    ]);
    expect(finalTarget("PERSON|j cruz", decisions)).to.deep.equal({ create: "PERSON|juan cruz" });
    expect(finalTarget("PERSON|m reyes", decisions)).to.deep.equal({ existing: "e1" });
  });
});

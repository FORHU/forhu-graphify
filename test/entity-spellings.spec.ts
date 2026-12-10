import { expect } from "chai";
import { keptSpellings } from "../src/repositories/entity.repository";

const entity = { normalizedKey: "maria reyes", canonicalName: "Maria Reyes", aliases: ["m reyes"] };
const remaining = (texts: string[], keys: string[], legacy = false) => ({ texts: new Set(texts), keys: new Set(keys), legacy });

describe("entity spellings after a removal", () => {
  it("changes nothing while every spelling is still used", () => {
    expect(keptSpellings(entity, remaining(["Maria Reyes", "M. Reyes"], ["maria reyes", "m reyes"]))).to.equal(null);
  });

  it("drops an alias once no mention uses it", () => {
    expect(keptSpellings(entity, remaining(["Maria Reyes"], ["maria reyes"]))).to.deep.equal({ canonicalName: "Maria Reyes", normalizedKey: "maria reyes", aliases: [] });
  });

  it("renames and rekeys the entity when the spelling it was named by is gone", () => {
    expect(keptSpellings(entity, remaining(["M. Reyes"], ["m reyes"]))).to.deep.equal({ canonicalName: "M. Reyes", normalizedKey: "m reyes", aliases: [] });
  });

  it("keeps the key and aliases of entities with mentions saved before keys were stored", () => {
    expect(keptSpellings(entity, remaining(["M. Reyes"], [], true))).to.deep.equal({ canonicalName: "M. Reyes", normalizedKey: "maria reyes", aliases: ["m reyes"] });
  });
});

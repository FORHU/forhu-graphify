import { expect } from "chai";
import { APIConnectionTimeoutError, APIError } from "openai";
import { z } from "zod";
import type { ConverseCommandOutput } from "@aws-sdk/client-bedrock-runtime";
import * as config from "../src/config";
import Llm, { StructuredCall, addUsage, emptyUsage, noteOpenAiFailure, openAiSkipReason, resetOpenAiSkip, totalCalls, usageParts } from "../src/lib/llm";
import { bedrockModelName, converseInput, jsonSchemaOf, readConverse } from "../src/lib/bedrock";
import { classifyOpenAiError } from "../src/lib/llm-errors";
import { openAiCircuit } from "../src/lib/redis";
import { extractionCall } from "../src/services/entity-extract.service";
import { tieBreakSchema } from "../src/services/entity-resolve.service";
import { labelSchema } from "../src/services/community-label.service";
import { restoreAll, stub } from "./support/stub";

const schema = z.object({ answers: z.array(z.object({ pair: z.number().int(), same: z.enum(["yes", "no", "unsure"]) })) });
const call: StructuredCall<z.infer<typeof schema>> = { schema, name: "same_entity", system: "sys", user: "pairs" };
const usage = (model: string) => ({ model, calls: 1, inputTokens: 10, outputTokens: 2, cachedInputTokens: 0 });

/** An OpenAI error as the SDK builds it from a response. */
function openAiError(status: number, code: string | null, type?: string): APIError {
  return APIError.generate(status, { error: { code, type, message: "x" } }, undefined, new Headers());
}

/** Sets config values for one test. The router reads them through the module's exports at call time, so this changes
 * what it sees; afterEach puts the originals back. */
const afterRestore: (() => void)[] = [];
function withConfig(values: Partial<Record<"GRAPHIFY_LLM_PRIMARY" | "GRAPHIFY_LLM_FALLBACK" | "OPENAI_API_KEY", string>>): void {
  for (const [name, value] of Object.entries(values)) {
    const original = (config as Record<string, unknown>)[name];
    Object.defineProperty(config, name, { value, configurable: true, writable: true, enumerable: true });
    afterRestore.push(() => Object.defineProperty(config, name, { value: original, configurable: true, writable: true, enumerable: true }));
  }
}

describe("OpenAI error classes", () => {
  it("treats used-up credits and spend limits as quota, whatever the type says", () => {
    for (const code of ["credit_balance_exhausted", "organization_spend_limit_exceeded", "project_spend_limit_exceeded", "api_key_spend_limit_exceeded", "organization_usage_limit_exceeded", "insufficient_quota"]) {
      expect(classifyOpenAiError(openAiError(429, code, "insufficient_quota")), code).to.equal("quota");
    }
    expect(classifyOpenAiError(openAiError(429, null, "insufficient_quota"))).to.equal("quota");
  });

  it("treats rate limits, timeouts, lost connections and server errors as passing", () => {
    expect(classifyOpenAiError(openAiError(429, "rate_limit_exceeded", "requests"))).to.equal("transient");
    expect(classifyOpenAiError(openAiError(429, "slow_down", "rate_limit_error"))).to.equal("transient");
    expect(classifyOpenAiError(openAiError(429, null))).to.equal("transient");
    expect(classifyOpenAiError(openAiError(500, null))).to.equal("transient");
    expect(classifyOpenAiError(openAiError(503, null))).to.equal("transient");
    expect(classifyOpenAiError(new APIConnectionTimeoutError())).to.equal("transient");
  });

  it("treats a refused key as auth, and a bad request or a plain error as fatal", () => {
    expect(classifyOpenAiError(openAiError(401, "invalid_api_key"))).to.equal("auth");
    expect(classifyOpenAiError(openAiError(403, null))).to.equal("auth");
    expect(classifyOpenAiError(openAiError(400, "invalid_json_schema"))).to.equal("fatal");
    expect(classifyOpenAiError(openAiError(404, "model_not_found"))).to.equal("fatal");
    expect(classifyOpenAiError(new Error("OPENAI_API_KEY is not set"))).to.equal("fatal");
    expect(classifyOpenAiError(undefined)).to.equal("fatal");
  });
});

describe("the provider router", () => {
  let circuit: string | null;
  let opened: { reason: string; seconds: number }[];

  beforeEach(() => {
    resetOpenAiSkip();
    circuit = null;
    opened = [];
    stub(openAiCircuit, "reason", async () => circuit);
    stub(openAiCircuit, "open", async (reason: string, seconds: number) => {
      opened.push({ reason, seconds });
      circuit = reason;
    });
  });
  afterEach(() => {
    restoreAll();
    while (afterRestore.length) afterRestore.pop()!();
    resetOpenAiSkip();
  });

  it("uses OpenAI only, as before, while the fallback is off", async () => {
    withConfig({ GRAPHIFY_LLM_FALLBACK: "none" });
    const bedrock = stub(Llm, "bedrock", async () => ({ parsed: null, usage: usage("claude-haiku-5-5") }));
    stub(Llm, "openai", async () => {
      throw openAiError(429, "credit_balance_exhausted", "insufficient_quota");
    });
    let thrown: unknown;
    await Llm.structured(call).catch((err) => (thrown = err));
    expect((thrown as APIError).status).to.equal(429);
    expect(bedrock.calls).to.have.length(0);
    expect(opened).to.deep.equal([]);
  });

  it("goes to Bedrock when OpenAI's credits run out, and every later call skips OpenAI", async () => {
    withConfig({ GRAPHIFY_LLM_FALLBACK: "bedrock" });
    const openai = stub(Llm, "openai", async () => {
      throw openAiError(429, "credit_balance_exhausted", "insufficient_quota");
    });
    const bedrock = stub(Llm, "bedrock", async () => ({ parsed: { answers: [] }, usage: usage("claude-haiku-5-5") }));

    expect((await Llm.structured(call)).usage.model).to.equal("claude-haiku-5-5");
    expect(opened).to.have.length(1);
    expect(opened[0].reason).to.equal("quota");

    await Llm.structured(call);
    expect(openai.calls).to.have.length(1);
    expect(bedrock.calls).to.have.length(2);
    expect(await openAiSkipReason()).to.equal("quota");
  });

  it("skips OpenAI when another worker opened the circuit", async () => {
    withConfig({ GRAPHIFY_LLM_FALLBACK: "bedrock" });
    circuit = "auth";
    const openai = stub(Llm, "openai", async () => ({ parsed: null, usage: usage("gpt-5.6-luna") }));
    stub(Llm, "bedrock", async () => ({ parsed: null, usage: usage("claude-haiku-5-5") }));
    await Llm.structured(call);
    expect(openai.calls).to.have.length(0);
  });

  it("sends only the one call to Bedrock on a passing error", async () => {
    withConfig({ GRAPHIFY_LLM_FALLBACK: "bedrock" });
    let fail = true;
    const openai = stub(Llm, "openai", async () => {
      if (fail) {
        fail = false;
        throw openAiError(503, null);
      }
      return { parsed: { answers: [] }, usage: usage("gpt-5.6-luna") };
    });
    const bedrock = stub(Llm, "bedrock", async () => ({ parsed: { answers: [] }, usage: usage("claude-haiku-5-5") }));
    expect((await Llm.structured(call)).usage.model).to.equal("claude-haiku-5-5");
    expect((await Llm.structured(call)).usage.model).to.equal("gpt-5.6-luna");
    expect(opened).to.deep.equal([]);
    expect(openai.calls).to.have.length(2);
    expect(bedrock.calls).to.have.length(1);
  });

  it("throws a bad request instead of hiding it on Bedrock", async () => {
    withConfig({ GRAPHIFY_LLM_FALLBACK: "bedrock" });
    stub(Llm, "openai", async () => {
      throw openAiError(400, "invalid_json_schema");
    });
    const bedrock = stub(Llm, "bedrock", async () => ({ parsed: null, usage: usage("claude-haiku-5-5") }));
    let thrown: unknown;
    await Llm.structured(call).catch((err) => (thrown = err));
    expect((thrown as APIError).status).to.equal(400);
    expect(bedrock.calls).to.have.length(0);
  });

  it("uses Bedrock alone when it reads first or there is no OpenAI key", async () => {
    const openai = stub(Llm, "openai", async () => ({ parsed: null, usage: usage("gpt-5.6-luna") }));
    stub(Llm, "bedrock", async () => ({ parsed: null, usage: usage("claude-haiku-5-5") }));
    withConfig({ GRAPHIFY_LLM_PRIMARY: "bedrock" });
    await Llm.structured(call);
    withConfig({ GRAPHIFY_LLM_PRIMARY: "openai", OPENAI_API_KEY: "" });
    await Llm.structured(call);
    expect(openai.calls).to.have.length(0);
  });

  it("opens the circuit on a billing error from the Batch API only while the fallback is on", async () => {
    withConfig({ GRAPHIFY_LLM_FALLBACK: "none" });
    expect(await noteOpenAiFailure(openAiError(429, "credit_balance_exhausted"))).to.equal("quota");
    expect(opened).to.deep.equal([]);
    withConfig({ GRAPHIFY_LLM_FALLBACK: "bedrock" });
    await noteOpenAiFailure(openAiError(429, "rate_limit_exceeded"));
    expect(opened).to.deep.equal([]);
    await noteOpenAiFailure(openAiError(429, "project_spend_limit_exceeded"));
    expect(opened.map((o) => o.reason)).to.deep.equal(["quota"]);
  });
});

describe("usage totals across providers", () => {
  it("takes the model of the first calls added, so a document read by Bedrock is priced as Bedrock", () => {
    const total = emptyUsage();
    addUsage(total, emptyUsage());
    expect(total.model).to.equal("gpt-5.6-luna");
    addUsage(total, usage("bedrock/global.anthropic.claude-haiku-5-5"));
    addUsage(total, usage("bedrock/global.anthropic.claude-haiku-5-5"));
    expect(total).to.include({ model: "bedrock/global.anthropic.claude-haiku-5-5", calls: 2, inputTokens: 20 });
    expect(total.others).to.equal(undefined);
  });

  it("keeps another model's calls apart when the provider changes partway", () => {
    const total = { ...emptyUsage(), purpose: "entities" as const };
    addUsage(total, usage("gpt-5.6-luna"));
    addUsage(total, usage("bedrock/global.anthropic.claude-haiku-5-5"));
    addUsage(total, usage("gpt-5.6-luna"));
    addUsage(total, usage("bedrock/global.anthropic.claude-haiku-5-5"));
    expect(total).to.include({ model: "gpt-5.6-luna", calls: 2, inputTokens: 20 });
    expect(totalCalls(total)).to.equal(4);
    expect(usageParts(total)).to.deep.equal([
      { model: "gpt-5.6-luna", calls: 2, inputTokens: 20, outputTokens: 4, cachedInputTokens: 0, purpose: "entities" },
      { model: "bedrock/global.anthropic.claude-haiku-5-5", calls: 2, inputTokens: 20, outputTokens: 4, cachedInputTokens: 0, purpose: "entities" },
    ]);
  });

  it("merges a total that already has others, and drops empty parts", () => {
    const inner = emptyUsage();
    addUsage(inner, usage("bedrock/global.anthropic.claude-haiku-5-5"));
    addUsage(inner, usage("gpt-5.6-luna"));
    const outer = { ...emptyUsage(), batch: true };
    addUsage(outer, usage("gpt-5.6-luna"));
    addUsage(outer, inner);
    expect(usageParts(outer)).to.deep.equal([
      { model: "gpt-5.6-luna", calls: 2, inputTokens: 20, outputTokens: 4, cachedInputTokens: 0, batch: true },
      { model: "bedrock/global.anthropic.claude-haiku-5-5", calls: 1, inputTokens: 10, outputTokens: 2, cachedInputTokens: 0, batch: true },
    ]);
    expect(usageParts(emptyUsage())).to.deep.equal([]);
  });
});

describe("the Bedrock request", () => {
  it("names the model as the API records Bedrock: bedrock/ and the profile ID", () => {
    expect(bedrockModelName("global.anthropic.claude-haiku-5-5")).to.equal("bedrock/global.anthropic.claude-haiku-5-5");
    expect(bedrockModelName(" au.anthropic.claude-haiku-4-5-20251001-v1:0")).to.equal("bedrock/au.anthropic.claude-haiku-4-5-20251001-v1:0");
    expect(bedrockModelName("anthropic.claude-haiku-5-5")).to.equal("bedrock/anthropic.claude-haiku-5-5");
  });

  it("sends the prompts and the strict schema through Converse's structured output", () => {
    const input = converseInput(call, "global.anthropic.claude-haiku-5-5");
    expect(input.modelId).to.equal("global.anthropic.claude-haiku-5-5");
    expect(input.system).to.deep.equal([{ text: "sys" }]);
    expect(input.messages).to.deep.equal([{ role: "user", content: [{ text: "pairs" }] }]);
    expect(input.inferenceConfig?.maxTokens).to.equal(config.GRAPHIFY_BEDROCK_MAX_TOKENS);
    const format = input.outputConfig?.textFormat;
    expect(format?.type).to.equal("json_schema");
    const json = format?.structure && "jsonSchema" in format.structure ? format.structure.jsonSchema : undefined;
    expect(json?.name).to.equal("same_entity");
    expect(JSON.parse(json!.schema!)).to.deep.equal(jsonSchemaOf(call));
  });

  it("reads a checked answer and the tokens", () => {
    const out = {
      stopReason: "end_turn",
      output: { message: { role: "assistant", content: [{ text: '{"answers":[{"pair":0,"same":"yes"}]}' }] } },
      usage: { inputTokens: 900, outputTokens: 40, totalTokens: 940, cacheReadInputTokens: 100 },
    } as unknown as ConverseCommandOutput;
    const result = readConverse(call, out, "claude-haiku-5-5");
    expect(result.parsed).to.deep.equal({ answers: [{ pair: 0, same: "yes" }] });
    expect(result.usage).to.deep.equal({ model: "claude-haiku-5-5", calls: 1, inputTokens: 1000, outputTokens: 40, cachedInputTokens: 100 });
  });

  it("counts a cut-off or ill-fitting answer as no answer, but still counts its tokens", () => {
    const cut = { stopReason: "max_tokens", output: { message: { content: [{ text: '{"answers":[' }] } }, usage: { inputTokens: 5, outputTokens: 7 } };
    expect(readConverse(call, cut as unknown as ConverseCommandOutput).parsed).to.equal(null);
    expect(readConverse(call, cut as unknown as ConverseCommandOutput).usage.outputTokens).to.equal(7);
    const wrong = { stopReason: "end_turn", output: { message: { content: [{ text: '{"answers":[{"pair":"a"}]}' }] } } };
    expect(readConverse(call, wrong as unknown as ConverseCommandOutput).parsed).to.equal(null);
    const notJson = { stopReason: "end_turn", output: { message: { content: [{ text: "Sure!" }] } } };
    expect(readConverse(call, notJson as unknown as ConverseCommandOutput).parsed).to.equal(null);
  });
});

/** Bedrock's structured output rules (its user guide): every object closes with additionalProperties false; no number
 * or length limits; at most 12 optional properties and 16 union-typed ones in a schema. */
function bedrockProblems(schema: unknown): string[] {
  const problems: string[] = [];
  let optional = 0;
  let unions = 0;
  const walk = (node: unknown, path: string): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach((n, i) => walk(n, `${path}[${i}]`));
    const n = node as Record<string, unknown>;
    for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength"]) {
      if (key in n) problems.push(`${path}: ${key}`);
    }
    if (typeof n.minItems === "number" && n.minItems > 1) problems.push(`${path}: minItems ${n.minItems}`);
    if (n.type === "object" || n.properties) {
      if (n.additionalProperties !== false) problems.push(`${path}: additionalProperties`);
      const required = new Set((n.required as string[]) ?? []);
      for (const [name, prop] of Object.entries((n.properties as Record<string, unknown>) ?? {})) {
        if (!required.has(name)) optional++;
        const p = prop as Record<string, unknown>;
        if (Array.isArray(p.type) || p.anyOf) unions++;
      }
    }
    for (const [key, value] of Object.entries(n)) walk(value, `${path}.${key}`);
  };
  walk(schema, "$");
  if (optional > 12) problems.push(`${optional} optional properties`);
  if (unions > 16) problems.push(`${unions} union-typed properties`);
  return problems;
}

describe("graphify's schemas on Bedrock", () => {
  it("meet Bedrock's structured output rules once the integer bounds zod adds are dropped", () => {
    const calls: StructuredCall<unknown>[] = [
      extractionCall("a.pdf", [{ index: 0, page: 1, text: "x" }] as never),
      { schema: tieBreakSchema, name: "same_entity", system: "s", user: "u" },
      { schema: labelSchema, name: "group_labels", system: "s", user: "u" },
    ];
    for (const c of calls) {
      const schema = jsonSchemaOf(c);
      expect(bedrockProblems(schema), c.name).to.deep.equal([]);
      expect(schema).not.to.have.property("$schema");
    }
  });
});

describe("the backfill while OpenAI is unavailable", () => {
  afterEach(() => {
    restoreAll();
    resetOpenAiSkip();
  });

  it("sends no batch and leaves the documents waiting", async () => {
    const { default: BatchExtractSvc } = await import("../src/services/batch-extract.service");
    const { default: BatchRepo } = await import("../src/repositories/batch.repository");
    stub(openAiCircuit, "reason", async () => "quota");
    const pending = stub(BatchRepo, "listPending", async () => []);
    expect(await BatchExtractSvc.submitPending()).to.equal(0);
    expect(pending.calls).to.have.length(0);
  });
});

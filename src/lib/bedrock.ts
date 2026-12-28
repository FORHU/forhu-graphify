import { BedrockRuntimeClient, ConverseCommand, ConverseCommandInput, ConverseCommandOutput } from "@aws-sdk/client-bedrock-runtime";
import { zodTextFormat } from "openai/helpers/zod";
import type { z } from "zod";
import { GRAPHIFY_BEDROCK_MAX_TOKENS, GRAPHIFY_BEDROCK_MODEL, GRAPHIFY_BEDROCK_REGION } from "../config";
import type { LlmUsage, StructuredCall } from "./llm";

/** The first call with a new schema can take up to ~90 s while Bedrock compiles it; later calls reuse it for 24 h. */
const TIMEOUT_MS = 120_000;
let client: BedrockRuntimeClient | null = null;

/** No endpoint override: AWS_SQS_ENDPOINT (LocalStack) is for SQS only, and LocalStack has no Bedrock. */
function bedrock(): BedrockRuntimeClient {
  client ??= new BedrockRuntimeClient({ region: GRAPHIFY_BEDROCK_REGION, maxAttempts: 3, requestHandler: { requestTimeout: TIMEOUT_MS } });
  return client;
}

/** The name LlmUsage reports: "bedrock/" and the model or profile ID ("bedrock/global.anthropic.claude-haiku-5-5"), the
 * form chat-wonder-v2-api's Bedrock backup reports too. ilovelawyer-api records a "bedrock/" name as provider BEDROCK,
 * apart from OpenAI, and prices it by the profile's scope (a geographic or in-Region profile costs 10% more than
 * global). */
export function bedrockModelName(id = GRAPHIFY_BEDROCK_MODEL): string {
  return `bedrock/${id.trim()}`;
}

/** Keywords Bedrock's structured output refuses with a 400. zod's `.int()` adds safe-integer minimum and maximum, which
 * OpenAI accepts and Bedrock doesn't; the answer is still checked with the zod schema itself. */
const UNSUPPORTED = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength"]);

function withoutUnsupported(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutUnsupported);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (UNSUPPORTED.has(key) && typeof value === "number") continue;
    // Bedrock takes minItems 0 or 1 only.
    if (key === "minItems" && typeof value === "number" && value > 1) continue;
    out[key] = withoutUnsupported(value);
  }
  return out;
}

/** The strict JSON Schema OpenAI receives (additionalProperties false, every field required), without the keywords
 * Bedrock's structured output refuses. */
export function jsonSchemaOf<T>(call: StructuredCall<T>): Record<string, unknown> {
  const schema = withoutUnsupported(zodTextFormat(call.schema as z.ZodType<T> & z.ZodObject, call.name).schema) as Record<string, unknown>;
  // zod marks the schema draft-07; Bedrock reads a subset of draft 2020-12, so the marker is left off.
  delete schema.$schema;
  return schema;
}

/** The Converse request for one structured call. */
export function converseInput<T>(call: StructuredCall<T>, modelId = GRAPHIFY_BEDROCK_MODEL): ConverseCommandInput {
  return {
    modelId,
    system: [{ text: call.system }],
    messages: [{ role: "user", content: [{ text: call.user }] }],
    inferenceConfig: { maxTokens: GRAPHIFY_BEDROCK_MAX_TOKENS },
    outputConfig: {
      textFormat: { type: "json_schema", structure: { jsonSchema: { name: call.name, schema: JSON.stringify(jsonSchemaOf(call)) } } },
    },
  };
}

/** Stop reasons that leave the JSON cut off or withheld. */
const NO_ANSWER = new Set(["max_tokens", "guardrail_intervened", "content_filtered", "model_context_window_exceeded"]);

/** The answer, checked against the schema, and the tokens. A cut-off answer or one that doesn't fit counts as no
 * answer, as OpenAI's `output_parsed` does. Input tokens include cache reads and writes, as OpenAI counts them. */
export function readConverse<T>(call: StructuredCall<T>, out: ConverseCommandOutput, model = bedrockModelName()): { parsed: T | null; usage: LlmUsage } {
  const u = out.usage;
  const cached = u?.cacheReadInputTokens ?? 0;
  const usage: LlmUsage = {
    model,
    calls: 1,
    inputTokens: (u?.inputTokens ?? 0) + cached + (u?.cacheWriteInputTokens ?? 0),
    outputTokens: u?.outputTokens ?? 0,
    cachedInputTokens: cached,
  };
  if (out.stopReason && NO_ANSWER.has(out.stopReason)) return { parsed: null, usage };
  const text = (out.output?.message?.content ?? []).map((c) => c.text ?? "").join("");
  try {
    const result = text ? call.schema.safeParse(JSON.parse(text)) : null;
    return { parsed: result?.success ? result.data : null, usage };
  } catch {
    return { parsed: null, usage };
  }
}

export async function bedrockStructured<T>(call: StructuredCall<T>): Promise<{ parsed: T | null; usage: LlmUsage }> {
  return readConverse(call, await bedrock().send(new ConverseCommand(converseInput(call))));
}

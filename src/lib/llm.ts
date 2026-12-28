import OpenAI, { toFile } from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import type { z } from "zod";
import { GRAPHIFY_LLM_COOLDOWN_SECONDS, GRAPHIFY_LLM_FALLBACK, GRAPHIFY_LLM_MODEL, GRAPHIFY_LLM_PRIMARY, OPENAI_API_KEY } from "../config";
import logger from "../utils/logger";
import { bedrockStructured } from "./bedrock";
import { classifyOpenAiError } from "./llm-errors";
import { openAiCircuit } from "./redis";

/** Token counts for one document's LLM work, summed over calls and sent to the API for LlmUsage. */
export interface LlmUsage {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** What the tokens were spent on, for the API's LlmUsage feature: reading documents or naming groups. */
  purpose?: "entities" | "clusters";
  /** Spent through the Batch API (the backfill), which OpenAI bills at half price. */
  batch?: boolean;
}

export const emptyUsage = (model = GRAPHIFY_LLM_MODEL): LlmUsage => ({ model, calls: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 });

/** Sums `more` into `into`. An empty total takes the model of the first calls added, so a document read by Bedrock is
 * priced as Bedrock. If the provider changes partway through one document, the total keeps the first model. */
export function addUsage(into: LlmUsage, more: LlmUsage): LlmUsage {
  if (!into.calls && more.calls) into.model = more.model;
  into.calls += more.calls;
  into.inputTokens += more.inputTokens;
  into.outputTokens += more.outputTokens;
  into.cachedInputTokens += more.cachedInputTokens;
  return into;
}

/** One structured call: the model must answer in `schema` (OpenAI structured outputs), so nothing is parsed
 * from free text. Swappable in tests through `Llm.structured`. */
export interface StructuredCall<T> {
  schema: z.ZodType<T>;
  name: string;
  system: string;
  user: string;
}

const TIMEOUT_MS = 120_000;
let client: OpenAI | null = null;

function openai(): OpenAI {
  if (!OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set");
  client ??= new OpenAI({ apiKey: OPENAI_API_KEY, timeout: TIMEOUT_MS, maxRetries: 2 });
  return client;
}

/** The Responses API body for one structured call. A direct call and a Batch API line send the same body. */
export function requestBody<T>(call: StructuredCall<T>) {
  return {
    model: GRAPHIFY_LLM_MODEL,
    reasoning: { effort: "low" as const },
    // Client documents are not kept by OpenAI for later turns.
    store: false,
    input: [
      { role: "system" as const, content: call.system },
      { role: "user" as const, content: call.user },
    ],
    text: { format: zodTextFormat(call.schema as z.ZodType<T> & z.ZodObject, call.name) },
  };
}

interface ResponseUsageLike {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number } | null;
}

/** One call's tokens, from a Responses API usage block. */
export function usageOf(model: string | undefined, u: ResponseUsageLike | null | undefined): LlmUsage {
  return {
    model: model || GRAPHIFY_LLM_MODEL,
    calls: 1,
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cachedInputTokens: u?.input_tokens_details?.cached_tokens ?? 0,
  };
}

type StructuredResult<T> = Promise<{ parsed: T | null; usage: LlmUsage }>;

/** This process's copy of the shared circuit (lib/redis.ts), so OpenAI is skipped even while Redis is down. */
let skipOpenAiUntil = 0;
let skipReason: string | null = null;

/** Why OpenAI is being skipped right now ("quota" or "auth"), or null when it should be tried. */
export async function openAiSkipReason(now = Date.now()): Promise<string | null> {
  if (now < skipOpenAiUntil) return skipReason;
  return openAiCircuit.reason().catch(() => null);
}

async function skipOpenAi(reason: string): Promise<void> {
  skipOpenAiUntil = Date.now() + GRAPHIFY_LLM_COOLDOWN_SECONDS * 1000;
  skipReason = reason;
  await openAiCircuit.open(reason, GRAPHIFY_LLM_COOLDOWN_SECONDS).catch(() => undefined);
}

/** For a call outside Llm.structured (the backfill's Batch API): a billing or key error makes every worker skip
 * OpenAI, as a direct call's would. Only with the Bedrock fallback on. Returns the failure's class. */
export async function noteOpenAiFailure(err: unknown): Promise<string> {
  const failure = classifyOpenAiError(err);
  if (GRAPHIFY_LLM_FALLBACK === "bedrock" && (failure === "quota" || failure === "auth")) {
    await skipOpenAi(failure);
    logger.error("Graphify: OpenAI unavailable, backfill held", { failure, err, cooldownSeconds: GRAPHIFY_LLM_COOLDOWN_SECONDS });
  }
  return failure;
}

/** For tests: forgets this process's copy of the circuit. */
export function resetOpenAiSkip(): void {
  skipOpenAiUntil = 0;
  skipReason = null;
}

export default class Llm {
  /**
   * One structured call, on OpenAI or Bedrock:
   * - GRAPHIFY_LLM_PRIMARY=bedrock, or no OPENAI_API_KEY: Bedrock only.
   * - Otherwise OpenAI. With GRAPHIFY_LLM_FALLBACK=bedrock, a billing or key error sends this call to Bedrock and makes
   *   every worker skip OpenAI for GRAPHIFY_LLM_COOLDOWN_SECONDS; a rate limit or outage that outlasts the SDK's
   *   retries sends only this call. A bad request is thrown as before. If Bedrock fails too, its error is thrown and
   *   the event is retried like any other failure.
   */
  static async structured<T>(call: StructuredCall<T>): StructuredResult<T> {
    if (GRAPHIFY_LLM_PRIMARY === "bedrock" || !OPENAI_API_KEY) return Llm.bedrock(call);
    if (GRAPHIFY_LLM_FALLBACK !== "bedrock") return Llm.openai(call);
    if (await openAiSkipReason()) return Llm.bedrock(call);
    try {
      return await Llm.openai(call);
    } catch (err) {
      const failure = classifyOpenAiError(err);
      if (failure === "fatal") throw err;
      if (failure === "quota" || failure === "auth") {
        await skipOpenAi(failure);
        // Error level, so a log-based alert can page: someone has to pay, raise a limit or fix the key.
        logger.error("Graphify: OpenAI unavailable, using Bedrock", { failure, err, cooldownSeconds: GRAPHIFY_LLM_COOLDOWN_SECONDS });
      } else {
        logger.warn("Graphify: OpenAI call failed, using Bedrock for it", { failure, err });
      }
      return Llm.bedrock(call);
    }
  }

  /** Swappable in tests. */
  static async openai<T>(call: StructuredCall<T>): StructuredResult<T> {
    const response = await openai().responses.parse(requestBody(call));
    return { parsed: (response.output_parsed as T | null) ?? null, usage: usageOf(response.model, response.usage) };
  }

  /** Swappable in tests. */
  static async bedrock<T>(call: StructuredCall<T>): StructuredResult<T> {
    return bedrockStructured(call);
  }
}

export interface BatchJob {
  id: string;
  /** OpenAI's status: validating, in_progress, finalizing, completed, failed, expired, cancelling, cancelled. */
  status: string;
  outputFileId: string | null;
  errorFileId: string | null;
}

/** The OpenAI Batch API, for the backfill. Swappable in tests like Llm. */
export class LlmBatch {
  /** Uploads the JSONL requests and starts a batch on /v1/responses. Returns the batch and its input file. */
  static async submit(jsonl: string): Promise<{ batchId: string; inputFileId: string }> {
    const file = await openai().files.create({ file: await toFile(Buffer.from(jsonl, "utf8"), "graphify-backfill.jsonl"), purpose: "batch" });
    try {
      const batch = await openai().batches.create({
        input_file_id: file.id,
        endpoint: "/v1/responses",
        completion_window: "24h",
        metadata: { service: "forhu-graphify", job: "entity-backfill" },
      });
      return { batchId: batch.id, inputFileId: file.id };
    } catch (err) {
      await LlmBatch.deleteFile(file.id);
      throw err;
    }
  }

  static async retrieve(batchId: string): Promise<BatchJob & { inputFileId: string }> {
    const b = await openai().batches.retrieve(batchId);
    return { id: b.id, status: b.status, outputFileId: b.output_file_id ?? null, errorFileId: b.error_file_id ?? null, inputFileId: b.input_file_id };
  }

  static async fileText(fileId: string): Promise<string> {
    return (await openai().files.content(fileId)).text();
  }

  /** Best effort: the files hold client text, so they are removed once read; a failure is only logged by the caller. */
  static async deleteFile(fileId: string): Promise<void> {
    await openai().files.delete(fileId).catch(() => undefined);
  }
}

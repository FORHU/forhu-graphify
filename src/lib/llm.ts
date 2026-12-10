import OpenAI, { toFile } from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import type { z } from "zod";
import { GRAPHIFY_LLM_MODEL, OPENAI_API_KEY } from "../config";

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

export function addUsage(into: LlmUsage, more: LlmUsage): LlmUsage {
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

export default class Llm {
  static async structured<T>(call: StructuredCall<T>): Promise<{ parsed: T | null; usage: LlmUsage }> {
    const response = await openai().responses.parse(requestBody(call));
    return { parsed: (response.output_parsed as T | null) ?? null, usage: usageOf(response.model, response.usage) };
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

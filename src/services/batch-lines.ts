import { LlmUsage, addUsage, emptyUsage, usageOf } from "../lib/llm";
import { RawExtraction, extractionSchema } from "./entity-extract.service";

// The JSONL the OpenAI Batch API reads and writes. Each request is one chunk batch of one document; its
// custom_id names both, so the answers are matched back to the document and its chunks when they return.

const SEPARATOR = "~";

export function customId(documentId: string, batchIndex: number): string {
  return `${documentId}${SEPARATOR}${batchIndex}`;
}

export function parseCustomId(id: string): { documentId: string; batchIndex: number } | null {
  const at = id.lastIndexOf(SEPARATOR);
  if (at <= 0) return null;
  const batchIndex = Number(id.slice(at + 1));
  return Number.isInteger(batchIndex) && batchIndex >= 0 ? { documentId: id.slice(0, at), batchIndex } : null;
}

/** One input line: a Responses API request, the same body a direct call sends. */
export function batchLine(id: string, body: object): string {
  return JSON.stringify({ custom_id: id, method: "POST", url: "/v1/responses", body });
}

interface ResponseBody {
  model?: string;
  status?: string;
  output?: { type?: string; content?: { type?: string; text?: string }[] }[];
  usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } | null };
}

/** The model's answer text in a Responses API body: its message's output_text parts, joined. */
export function outputText(body: ResponseBody): string | null {
  const parts = (body.output ?? [])
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? [])
    .filter((c) => c.type === "output_text" && typeof c.text === "string")
    .map((c) => c.text as string);
  return parts.length ? parts.join("") : null;
}

/** What came back for one document: each chunk batch's checked answer (null where it failed), and the tokens billed. */
export interface DocumentResult {
  answers: Map<number, RawExtraction | null>;
  usage: LlmUsage;
}

function resultFor(results: Map<string, DocumentResult>, documentId: string): DocumentResult {
  let result = results.get(documentId);
  if (!result) {
    result = { answers: new Map(), usage: { ...emptyUsage(), calls: 0, batch: true } };
    results.set(documentId, result);
  }
  return result;
}

/** Reads a batch's output and error files (JSONL) into one result per document. A line that failed, or whose
 * answer isn't valid JSON in the extraction schema, is a null answer; billed tokens are counted either way. */
export function collectResults(output: string, errors = ""): Map<string, DocumentResult> {
  const results = new Map<string, DocumentResult>();
  for (const line of `${output}\n${errors}`.split("\n")) {
    if (!line.trim()) continue;
    let row: { custom_id?: string; response?: { status_code?: number; body?: ResponseBody } | null; error?: unknown };
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const id = row.custom_id ? parseCustomId(row.custom_id) : null;
    if (!id) continue;
    const result = resultFor(results, id.documentId);
    const body = row.response?.body;
    if (body?.usage) {
      const usage = usageOf(body.model, body.usage);
      result.usage.model = usage.model;
      addUsage(result.usage, usage);
    }
    let answer: RawExtraction | null = null;
    if (!row.error && row.response?.status_code === 200 && body && body.status !== "incomplete") {
      const text = outputText(body);
      try {
        const parsed = text ? extractionSchema.safeParse(JSON.parse(text)) : null;
        answer = parsed?.success ? parsed.data : null;
      } catch {
        answer = null;
      }
    }
    // A repeat line never replaces a good answer with a failed one.
    if (answer || !result.answers.has(id.batchIndex)) result.answers.set(id.batchIndex, answer);
  }
  return results;
}

/** True when every one of the document's `expected` chunk batches came back with an answer. */
export function isComplete(result: DocumentResult | undefined, expected: number): boolean {
  if (!result) return false;
  for (let i = 0; i < expected; i++) if (!result.answers.get(i)) return false;
  return true;
}

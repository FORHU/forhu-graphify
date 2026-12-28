import { APIConnectionError } from "openai";

/**
 * What an OpenAI failure means for the Bedrock fallback:
 * - quota: credits used up or a spend or usage limit reached. Retrying won't help until someone pays or raises the limit.
 * - auth: the key or the account was refused (401, 403).
 * - transient: a rate limit, a timeout, a lost connection or a server error that outlasted the SDK's own retries.
 * - fatal: anything else, such as a bad request. Falling back would hide a bug, so it is thrown as before.
 */
export type OpenAiFailure = "quota" | "auth" | "transient" | "fatal";

/** 429 codes for billing and quota, from OpenAI's error codes guide. `error.type` can be insufficient_quota for any of
 * them, so the code decides; insufficient_quota and billing_hard_limit_reached are the older codes for the same thing. */
export const BILLING_CODES = new Set([
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "api_key_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "insufficient_quota",
  "billing_hard_limit_reached",
]);

/** 429 codes for plain rate limits: waiting helps. */
const RATE_LIMIT_CODES = new Set(["rate_limit_exceeded", "slow_down"]);

export function classifyOpenAiError(err: unknown): OpenAiFailure {
  if (err instanceof APIConnectionError) return "transient";
  const e = (err && typeof err === "object" ? err : {}) as { status?: unknown; code?: unknown; type?: unknown };
  const status = typeof e.status === "number" ? e.status : undefined;
  const code = typeof e.code === "string" ? e.code : undefined;
  const type = typeof e.type === "string" ? e.type : undefined;
  if (status === 429) {
    if (code && BILLING_CODES.has(code)) return "quota";
    if (code && RATE_LIMIT_CODES.has(code)) return "transient";
    return type === "insufficient_quota" ? "quota" : "transient";
  }
  if (status === 401 || status === 403) return "auth";
  if (status === 408 || status === 409 || (status !== undefined && status >= 500)) return "transient";
  return "fatal";
}

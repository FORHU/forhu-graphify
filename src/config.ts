import * as dotenv from "dotenv";
dotenv.config();

export const NODE_ENV = process.env.NODE_ENV || "development";
export const isProduction = NODE_ENV === "production";

export const PORT = Number(process.env.PORT || 3005);

/** Postgres + pgvector. Read by Prisma itself (prisma/schema.prisma); listed here so startup can check it. */
export const DATABASE_URL = process.env.DATABASE_URL || "";

/** Graphify's own Redis (build locks and debounce from Phase 3). Local default matches docker-compose.yml. */
export const REDIS_URL = process.env.REDIS_URL || "redis://:password@localhost:6380";

/** The only caller is ilovelawyer-api, which sends `Authorization: Bearer <key>`.
 * Must equal the API's GRAPHIFY_API_KEY. See middleware/service-auth.middleware.ts. */
export const GRAPHIFY_API_KEY = process.env.GRAPHIFY_API_KEY?.trim() || "";

/** Signs graphify's callbacks to the API (utils/hmac.ts). Must equal the API's GRAPHIFY_CALLBACK_SECRET. */
export const GRAPHIFY_CALLBACK_SECRET = process.env.GRAPHIFY_CALLBACK_SECRET?.trim() || "";

/** Requests to graphify are small (ids, filters). Document text is fetched from the API, never posted here. */
export const JSON_BODY_LIMIT = process.env.JSON_BODY_LIMIT || "1mb";

/** ilovelawyer-api's base URL, for its internal graphify routes (chunks, callback). */
export const ILOVELAWYER_API_URL = (process.env.ILOVELAWYER_API_URL || "").replace(/\/+$/, "");

/** Events the API publishes (document.ready/archived/deleted, case.deleted). Read by worker.ts only. */
export const GRAPHIFY_EVENTS_QUEUE_URL = process.env.GRAPHIFY_EVENTS_QUEUE_URL || "";
/** The events queue's dead-letter queue, watched by the metrics monitor. Defaults to the queue's URL + "-dlq". */
export const GRAPHIFY_EVENTS_DLQ_URL = process.env.GRAPHIFY_EVENTS_DLQ_URL || (GRAPHIFY_EVENTS_QUEUE_URL ? `${GRAPHIFY_EVENTS_QUEUE_URL}-dlq` : "");
export const AWS_REGION = process.env.AWS_REGION || "ap-southeast-1";
/** Local dev points SQS at the API's LocalStack (http://localhost:4566). Unset in production. */
export const AWS_SQS_ENDPOINT = process.env.AWS_SQS_ENDPOINT || undefined;

/** Phase 2 entity extraction calls OpenAI directly (not through Chat Wonder; decided 2026-12-09). Without a key
 * graphify still makes the free links and skips extraction. Never logged. */
export const OPENAI_API_KEY = process.env.OPENAI_API_KEY?.trim() || "";
/** The one chat model for every LLM job (extraction and name tie-breaks). */
export const GRAPHIFY_LLM_MODEL = process.env.GRAPHIFY_LLM_MODEL?.trim() || "gpt-5.6-luna";
/** Off switch for extraction while keeping the key set ("false"). */
export const GRAPHIFY_LLM_ENABLED = process.env.GRAPHIFY_LLM_ENABLED !== "false" && !!OPENAI_API_KEY;
/** The backfill reads documents through the OpenAI Batch API (half price, within 24 h). "false" reads them directly instead. */
export const GRAPHIFY_BATCH_ENABLED = GRAPHIFY_LLM_ENABLED && process.env.GRAPHIFY_BATCH_ENABLED !== "false";

/** Settings without which graphify must not run in production. Returns the missing names. */
export function missingRequiredConfig(extra: Record<string, string> = {}): string[] {
  const required: Record<string, string> = { DATABASE_URL, GRAPHIFY_API_KEY, GRAPHIFY_CALLBACK_SECRET, ...extra };
  return Object.entries(required)
    .filter(([, value]) => !value)
    .map(([name]) => name);
}

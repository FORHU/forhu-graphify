// Starting values for the free links, to be tuned on damages-test-docs/ and upload-test-files/.

/** Simhash bits that may differ for two texts to count as near-copies (DUPLICATE). */
export const NEAR_DUPLICATE_MAX_HAMMING = 3;

/** Centroid cosine similarity from which two documents count as similar (SIMILAR_CONTENT). */
export const SIMILAR_CONTENT_MIN = 0.82;

/** Centroid similarity range, together with a look-alike title, for VERSION_OF. */
export const VERSION_OF_MIN = 0.9;
export const VERSION_OF_MAX = 0.98;

/** How many nearest documents (by centroid) are compared for each new document. */
export const NEAREST_CANDIDATES = 20;

/** Text read per document for hashing. Long documents are fingerprinted on their first part. */
export const MAX_TEXT_CHARS = 2_000_000;

/** Chunks fetched from the API per page. */
export const CHUNK_PAGE_SIZE = 200;

// ── Phase 2: entities (gpt-5.6-luna) ────────────────────────────────────────
/** Characters of chunk text per extraction call (about 3,000 tokens). */
export const EXTRACT_BATCH_CHARS = 12_000;
/** Text luna reads per document, about 100 pages; the rest of a very long upload is not read for entities. */
export const MAX_EXTRACT_CHARS = 200_000;
export const MAX_MENTIONS_PER_DOCUMENT = 400;
/** Evidence quotes, stored and shown, are cut to this. */
export const QUOTE_MAX_CHARS = 280;
/** Name similarity (Jaro-Winkler) at or above which two spellings are merged without asking. */
export const MERGE_SIMILARITY = 0.95;
/** Below MERGE_SIMILARITY and at or above this, luna is asked whether they're the same. */
export const TIE_BREAK_SIMILARITY = 0.85;
/** Most close calls luna is asked about per document; the rest stay separate entities. */
export const MAX_TIE_BREAKS_PER_DOCUMENT = 20;
/** A SHARES_ENTITY link needs this much IDF in total: one rare shared name, or several common ones. */
export const MIN_SHARED_IDF = 0.3;
/** Evidence items (document, page, quote) kept per link. */
export const MAX_EVIDENCE_PER_LINK = 6;

// ── Phase 3: case rebuild ───────────────────────────────────────────────────
/** Quiet time after a case's last change before it is rebuilt (like the API's case-post-extraction). */
export const REBUILD_QUIET_MS = 20_000;
/** A group keeps its id, colour and label when this share of its members is the same as at the last rebuild. */
export const COMMUNITY_KEEP_SIMILARITY = 0.5;
/** Below this share, a kept group is renamed (luna) since what it holds has changed. */
export const COMMUNITY_RELABEL_BELOW = 0.8;
/** File names and shared entities shown to luna per group when naming it. */
export const LABEL_HINT_LIMIT = 8;
/** Entities listed per document on its details card, rarest first. */
export const CARD_ENTITY_LIMIT = 8;
/** A RUNNING build older than this is taken as crashed: marked FAILED and scheduled again. */
export const STUCK_BUILD_MS = 10 * 60_000;

// Phase 4: the backfill through the OpenAI Batch API.
/** Documents in one batch job; more wait for the next. */
export const BATCH_MAX_DOCUMENTS = 500;
/** Requests (chunk batches) in one batch file, well inside OpenAI's 50,000 and 200 MB limits. */
export const BATCH_MAX_REQUESTS = 20_000;
/** Times a document is sent before it is marked FAILED. */
export const BATCH_MAX_ATTEMPTS = 3;
/** A batch is sent once its oldest document has waited this long, so a running backfill fills it first. */
export const BATCH_GATHER_MS = 2 * 60_000;
/** How often the worker checks open batches and sends waiting documents. */
export const BATCH_TICK_MS = 60_000;

// Phase 5: metrics and alarms (services/metrics.service.ts, queues/metrics-monitor.ts).
/** How often the worker logs its metrics and checks the alarms. */
export const METRICS_INTERVAL_MS = 5 * 60_000;
/** An alarm still on is logged again this often, not every check. */
export const ALARM_REPEAT_MS = 60 * 60_000;
/** A rebuild due longer ago than this means no worker is taking them. */
export const REBUILD_OVERDUE_MS = 10 * 60_000;
export const ALARM_QUEUE_BACKLOG = 1_000;
export const ALARM_REBUILD_FAILURES_PER_HOUR = 3;
/** The plan's target: a 50-document case rebuilds in under 2 minutes. */
export const ALARM_SLOW_REBUILD_MS = 2 * 60_000;
/** OpenAI promises a batch within 24 hours. */
export const BATCH_OVERDUE_MS = 25 * 3600_000;

// LLM usage: each spend is saved (UsageReport) and sent to the API's LlmUsage ledger (services/usage-ledger.service.ts).
/** How often the worker sends usage reports the API hasn't acknowledged yet. */
export const USAGE_TICK_MS = 60_000;
/** Reports sent per tick; more wait for the next. */
export const USAGE_SEND_LIMIT = 200;
/** A failed send waits 1, 2, 4... minutes before the next try, never more than this. */
export const USAGE_MAX_BACKOFF_MS = 60 * 60_000;
/** Sent reports are kept this long, for checking graphify's spend against the API's ledger, then removed. */
export const USAGE_KEEP_SENT_MS = 30 * 24 * 3600_000;
/** A report still unsent after this long means the API isn't recording graphify's spend. */
export const ALARM_USAGE_UNSENT_MS = 60 * 60_000;

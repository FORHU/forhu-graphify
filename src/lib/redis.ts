import { createClient } from "redis";
import { REDIS_URL } from "../config";

const client = createClient({
  url: REDIS_URL,
  socket: {
    reconnectStrategy: (retries) => Math.min(retries * 200, 5000),
  },
});

client.on("error", () => {});

/** Called by server.ts (and later worker.ts) at startup, not on import, so tests never open a connection.
 * Never throws: until Redis is reachable, ping() reports it down and /health says "degraded". */
export async function connectRedis(): Promise<void> {
  if (client.isOpen) return;
  await client.connect().catch(() => {});
}

export async function disconnectRedis(): Promise<void> {
  if (client.isOpen) await client.quit().catch(() => {});
}

export const redis = {
  async ping(): Promise<boolean> {
    if (!client.isReady) return false;
    try {
      return (await client.ping()) === "PONG";
    } catch {
      return false;
    }
  },
};

const REBUILD_DUE = "graphify:rebuild-due";
const lockKey = (caseId: string) => `graphify:rebuild-lock:${caseId}`;

/** The case rebuild schedule (queues/case-rebuild.queue.ts): a sorted set of case ids by due time, so a
 * schedule survives a worker restart and several workers share it. */
export const rebuildSchedule = {
  /** Due `delayMs` from now. Scheduling again pushes the time back: the rebuild waits for a quiet spell. */
  async schedule(caseId: string, delayMs: number): Promise<void> {
    await client.zAdd(REBUILD_DUE, { score: Date.now() + delayMs, value: caseId });
  },

  /** Up to `limit` cases now due, each removed from the schedule. A case is returned to one worker only. */
  async takeDue(limit: number): Promise<string[]> {
    const due = await client.zRangeByScore(REBUILD_DUE, 0, Date.now(), { LIMIT: { offset: 0, count: limit } });
    const taken: string[] = [];
    for (const caseId of due) if ((await client.zRem(REBUILD_DUE, caseId)) === 1) taken.push(caseId);
    return taken;
  },

  async cancel(caseId: string): Promise<void> {
    await client.zRem(REBUILD_DUE, caseId);
  },

  /** How many case rebuilds are scheduled, and how many of those were due more than `overdueMs` ago. */
  async counts(overdueMs: number): Promise<{ due: number; overdue: number } | null> {
    if (!client.isReady) return null;
    const [due, overdue] = await Promise.all([client.zCard(REBUILD_DUE), client.zCount(REBUILD_DUE, 0, Date.now() - overdueMs)]);
    return { due, overdue };
  },

  /** When the case's next rebuild is due, or null if none is scheduled. */
  async dueAt(caseId: string): Promise<Date | null> {
    if (!client.isReady) return null;
    const score = await client.zScore(REBUILD_DUE, caseId);
    return score === null ? null : new Date(score);
  },

  /** One rebuild per case at a time across workers; expires on its own if a worker dies mid-build. */
  async lock(caseId: string, ttlSeconds: number): Promise<boolean> {
    return (await client.set(lockKey(caseId), "1", { NX: true, EX: ttlSeconds })) === "OK";
  },

  async unlock(caseId: string): Promise<void> {
    await client.del(lockKey(caseId));
  },
};

const BATCH_LOCK = "graphify:batch-lock";

/** One worker at a time sends and reads the backfill's batches (queues/batch-extract.queue.ts). */
export const batchLock = {
  async acquire(ttlSeconds: number): Promise<boolean> {
    if (!client.isReady) return false;
    return (await client.set(BATCH_LOCK, "1", { NX: true, EX: ttlSeconds })) === "OK";
  },

  async release(): Promise<void> {
    if (client.isReady) await client.del(BATCH_LOCK);
  },
};

const USAGE_LOCK = "graphify:usage-lock";

/** One worker at a time resends usage reports (queues/usage-report.queue.ts), so none is sent twice at once. */
export const usageLock = {
  async acquire(ttlSeconds: number): Promise<boolean> {
    if (!client.isReady) return false;
    return (await client.set(USAGE_LOCK, "1", { NX: true, EX: ttlSeconds })) === "OK";
  },

  async release(): Promise<void> {
    if (client.isReady) await client.del(USAGE_LOCK);
  },
};

const OPENAI_UNAVAILABLE = "graphify:llm:openai-unavailable";

/** Shared by every graphify process: while set, OpenAI is skipped and calls go to Bedrock (lib/llm.ts). Holds the
 * reason ("quota" or "auth") and expires after the cooldown, when the next call tries OpenAI again. */
export const openAiCircuit = {
  async open(reason: string, seconds: number): Promise<void> {
    if (client.isReady) await client.set(OPENAI_UNAVAILABLE, reason, { EX: seconds });
  },

  /** The reason OpenAI is being skipped, or null. Null too while Redis is down. */
  async reason(): Promise<string | null> {
    if (!client.isReady) return null;
    return client.get(OPENAI_UNAVAILABLE);
  },
};

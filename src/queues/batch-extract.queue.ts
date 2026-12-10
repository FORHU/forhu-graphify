import { GRAPHIFY_BATCH_ENABLED } from "../config";
import { BATCH_GATHER_MS, BATCH_MAX_DOCUMENTS, BATCH_TICK_MS } from "../constants/thresholds.constants";
import { batchLock } from "../lib/redis";
import BatchRepo from "../repositories/batch.repository";
import BatchExtractSvc from "../services/batch-extract.service";
import logger from "../utils/logger";

/** Long enough for one tick to read a large batch; a dead worker's lock lapses after it. */
const LOCK_SECONDS = 15 * 60;

/** Sending waits until the oldest queued document has waited BATCH_GATHER_MS, or a batch is full. */
export function shouldSubmit(pending: { count: number; oldest: Date | null }, now = Date.now()): boolean {
  if (!pending.count || !pending.oldest) return false;
  return pending.count >= BATCH_MAX_DOCUMENTS || now - pending.oldest.getTime() >= BATCH_GATHER_MS;
}

/**
 * The backfill's batch loop: every BATCH_TICK_MS one worker (a Redis lock) reads the batches OpenAI has
 * finished, then sends the documents waiting. Nothing runs while GRAPHIFY_BATCH_ENABLED is off.
 */
export default class BatchExtractQueue {
  private static timer: NodeJS.Timeout | null = null;
  private static ticking: Promise<void> | null = null;

  static start(): void {
    if (!GRAPHIFY_BATCH_ENABLED || this.timer) return;
    this.timer = setInterval(() => void this.tick(), BATCH_TICK_MS);
    void this.tick();
    logger.info("Graphify backfill batch loop started", { tickMs: BATCH_TICK_MS });
  }

  static async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.ticking;
  }

  static tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = this.run().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  private static async run(): Promise<void> {
    if (!(await batchLock.acquire(LOCK_SECONDS).catch(() => false))) return;
    try {
      await BatchExtractSvc.pollOpen();
      if (shouldSubmit(await BatchRepo.pendingSummary())) await BatchExtractSvc.submitPending();
    } catch (err) {
      logger.warn("Graphify: backfill batch tick failed", { err });
    } finally {
      await batchLock.release().catch(() => undefined);
    }
  }
}

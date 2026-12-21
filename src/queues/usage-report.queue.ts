import { USAGE_TICK_MS } from "../constants/thresholds.constants";
import { usageLock } from "../lib/redis";
import UsageLedger from "../services/usage-ledger.service";
import logger from "../utils/logger";

/** Long enough for one tick to send USAGE_SEND_LIMIT reports; a dead worker's lock lapses after it. */
const LOCK_SECONDS = 5 * 60;

/** Every USAGE_TICK_MS one worker (a Redis lock) sends the LLM usage the API hasn't acknowledged yet. */
export default class UsageReportQueue {
  private static timer: NodeJS.Timeout | null = null;
  private static ticking: Promise<void> | null = null;

  static start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), USAGE_TICK_MS);
    void this.tick();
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
    if (!(await usageLock.acquire(LOCK_SECONDS).catch(() => false))) return;
    try {
      await UsageLedger.flushDue();
    } catch (err) {
      logger.warn("Graphify: LLM usage resend failed", { err });
    } finally {
      await usageLock.release().catch(() => undefined);
    }
  }
}

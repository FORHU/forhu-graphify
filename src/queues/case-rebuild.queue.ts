import { REBUILD_QUIET_MS } from "../constants/thresholds.constants";
import { rebuildSchedule } from "../lib/redis";
import { CaseBuildRepo } from "../repositories/community.repository";
import CaseBuildSvc from "../services/case-build.service";
import logger from "../utils/logger";

/** Builds are light (in-memory graph, one luna call); two at once is plenty for one worker. */
const CONCURRENCY = 2;
const POLL_MS = 2_000;
/** A failed build is tried again after this. */
const RETRY_MS = 60_000;
const SWEEP_MS = 5 * 60_000;

/**
 * Debounced per-case rebuilds. Every document change schedules its case REBUILD_QUIET_MS ahead (a later change
 * pushes it back), and this loop runs the cases that are due. The schedule lives in Redis, so it survives a
 * restart and several workers share it. Builds left RUNNING by a dead worker are swept and scheduled again.
 */
export default class CaseRebuildQueue {
  private static running = false;
  private static active = 0;
  private static sweepTimer: NodeJS.Timeout | null = null;

  /** Never throws: a schedule lost to a Redis outage only delays the groups until the case's next change. */
  static async schedule(caseId: string, delayMs = REBUILD_QUIET_MS): Promise<void> {
    await rebuildSchedule.schedule(caseId, delayMs).catch((err) => logger.warn("Graphify: couldn't schedule a case rebuild", { err, caseId }));
  }

  static async cancel(caseId: string): Promise<void> {
    await rebuildSchedule.cancel(caseId).catch(() => {});
  }

  static start(): void {
    if (this.running) return;
    this.running = true;
    void this.sweep();
    this.sweepTimer = setInterval(() => void this.sweep(), SWEEP_MS);
    void this.loop();
    logger.info("Graphify rebuild queue started", { concurrency: CONCURRENCY, quietMs: REBUILD_QUIET_MS });
  }

  static async stop(): Promise<void> {
    this.running = false;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    while (this.active > 0) await new Promise((resolve) => setTimeout(resolve, 200));
  }

  private static async sweep(): Promise<void> {
    try {
      for (const caseId of await CaseBuildRepo.failStuck()) await this.schedule(caseId, 0);
    } catch (err) {
      logger.warn("Graphify: stuck-build sweep failed", { err });
    }
  }

  private static async loop(): Promise<void> {
    while (this.running) {
      const free = CONCURRENCY - this.active;
      const due = free > 0 ? await rebuildSchedule.takeDue(free).catch(() => [] as string[]) : [];
      for (const caseId of due) {
        this.active++;
        void CaseBuildSvc.rebuild(caseId)
          .then((outcome) => logger.info("Graphify: rebuild finished", { caseId, outcome }))
          .catch(async (err) => {
            logger.error("Graphify: rebuild failed", { err, caseId });
            await this.schedule(caseId, RETRY_MS);
          })
          .finally(() => this.active--);
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }
}

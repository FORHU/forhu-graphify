import { ALARM_REPEAT_MS, METRICS_INTERVAL_MS } from "../constants/thresholds.constants";
import MetricsSvc, { Alarm, alarmsFor } from "../services/metrics.service";
import logger from "../utils/logger";

/**
 * Every METRICS_INTERVAL_MS the worker logs one "Graphify metrics" line (queue depth, dead letters, rebuild times,
 * backfill, graph size) and checks the alarms. An alarm is logged at error level as "Graphify alarm: <CODE>" when it
 * starts, again every ALARM_REPEAT_MS while it lasts, and "Graphify alarm cleared: <CODE>" when it ends, so a log-based
 * alert (CloudWatch metric filter or similar) can page on "Graphify alarm".
 */
export default class MetricsMonitor {
  private static timer: NodeJS.Timeout | null = null;
  private static active = new Map<Alarm["code"], number>();

  static start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), METRICS_INTERVAL_MS);
    void this.check();
  }

  static stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  static async check(now = Date.now()): Promise<Alarm[]> {
    try {
      const metrics = await MetricsSvc.snapshot(new Date(now));
      logger.info("Graphify metrics", { metrics });
      const alarms = alarmsFor(metrics);
      this.report(alarms, now);
      return alarms;
    } catch (err) {
      logger.warn("Graphify: couldn't collect metrics", { err });
      return [];
    }
  }

  /** Logs alarms that started, repeats long-running ones, and notes the ones that ended. */
  static report(alarms: Alarm[], now: number): void {
    const current = new Set(alarms.map((a) => a.code));
    for (const alarm of alarms) {
      const last = this.active.get(alarm.code);
      if (last === undefined || now - last >= ALARM_REPEAT_MS) {
        logger.error(`Graphify alarm: ${alarm.code}`, { alarm: alarm.code, detail: alarm.message, ongoing: last !== undefined });
        this.active.set(alarm.code, now);
      }
    }
    for (const code of [...this.active.keys()]) {
      if (!current.has(code)) {
        logger.info(`Graphify alarm cleared: ${code}`, { alarm: code });
        this.active.delete(code);
      }
    }
  }
}

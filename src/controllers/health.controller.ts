import { Request, Response } from "express";
import { healthChecks } from "../lib/health-checks";

export default class HealthCtrl {
  /** Unauthenticated on purpose: Docker and the load balancer call it. It reveals only up/down. */
  static async check(_req: Request, res: Response) {
    const [databaseUp, redisUp] = await Promise.all([healthChecks.database(), healthChecks.redis()]);
    const healthy = databaseUp && redisUp;
    return res.status(healthy ? 200 : 503).json({
      status: healthy ? "ok" : "degraded",
      database: databaseUp ? "up" : "down",
      redis: redisUp ? "up" : "down",
    });
  }
}

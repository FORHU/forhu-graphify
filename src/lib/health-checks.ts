import prisma from "./prisma";
import { redis } from "./redis";

/** Each check resolves true when its dependency answers. Kept as one object so tests can swap a check.
 * Phase 1 adds the graphify-events queue. */
export const healthChecks = {
  database: (): Promise<boolean> =>
    prisma.$queryRaw`SELECT 1`.then(
      () => true,
      () => false,
    ),
  redis: (): Promise<boolean> => redis.ping(),
};

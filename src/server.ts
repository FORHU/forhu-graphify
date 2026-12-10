import app from "./app";
import { PORT, isProduction, missingRequiredConfig } from "./config";
import prisma from "./lib/prisma";
import { connectRedis, disconnectRedis } from "./lib/redis";
import logger from "./utils/logger";

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function start() {
  const missing = missingRequiredConfig();
  if (missing.length) {
    if (isProduction) throw new Error(`Missing required settings: ${missing.join(", ")}`);
    logger.warn("Missing settings; /v1 refuses every request until GRAPHIFY_API_KEY is set", { missing });
  }

  await prisma.$connect();
  await connectRedis();

  const server = app.listen(PORT, () => logger.info("Graphify API listening", { port: PORT }));

  const shutdown = (signal: string) => {
    logger.info("Graphify API shutting down", { signal });
    setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();
    server.close(async () => {
      await prisma.$disconnect().catch(() => {});
      await disconnectRedis();
      process.exit(0);
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

start().catch((err) => {
  logger.error("Graphify API failed to start", { err });
  // The logger strips error details; print the reason itself so a failed boot is diagnosable.
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

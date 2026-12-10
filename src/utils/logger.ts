import winston from "winston";
import DailyRotateFile from "winston-daily-rotate-file";

// Same rules as ilovelawyer-api's logger: graphify handles client document text, entity names and
// quotes, so log metadata is stripped of anything that could carry them. The top-level message is
// an event label only.
const sensitiveKeys = new Set([
  "text", "chunktext", "content", "quote", "quotes", "evidence", "reason", "name", "canonicalname",
  "aliases", "message", "messages", "prompt", "body", "payload", "headers", "request", "response",
  "stack", "detail", "token", "password", "authorization", "secret",
]);

function sanitize(value: unknown, seen = new WeakSet<object>()): unknown {
  if (!value || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    const err = value as Error & { status?: number; statusCode?: number; code?: string };
    return { type: "error", name: err.name, code: err.code, status: err.statusCode ?? err.status };
  }
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => sanitize(item, seen));
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !sensitiveKeys.has(key.toLowerCase().replace(/[_-]/g, "")))
      .map(([key, val]) => [key, sanitize(val, seen)]),
  );
}

export const metadataOnly = winston.format((info) => {
  const clean = sanitize(info) as Record<string, unknown>;
  return {
    ...clean,
    level: info.level,
    message: typeof info.message === "string" ? info.message : "Application event",
    [Symbol.for("level")]: info.level,
  };
});

export function retentionDays(value = process.env.LOG_RETENTION_DAYS): number {
  const days = Number(value ?? 14);
  if (!Number.isInteger(days) || days < 1 || days > 14) throw new Error("LOG_RETENTION_DAYS must be between 1 and 14");
  return days;
}

const isTest = process.env.NODE_ENV === "test";
const rotation = { datePattern: "YYYY-MM-DD", utc: true, maxSize: "10m", maxFiles: `${retentionDays()}d`, dirname: "logs" };

const logger = winston.createLogger({
  // LOG_LEVEL=warn quiets the per-event lines, e.g. in the load test.
  level: process.env.LOG_LEVEL || "info",
  silent: isTest,
  format: winston.format.combine(metadataOnly(), winston.format.timestamp(), winston.format.json()),
  transports: isTest
    ? [new winston.transports.Console()]
    : [
        new winston.transports.Console(),
        new DailyRotateFile({ ...rotation, filename: "error-%DATE%.log", level: "error" }),
        new DailyRotateFile({ ...rotation, filename: "combined-%DATE%.log" }),
      ],
});

export default logger;

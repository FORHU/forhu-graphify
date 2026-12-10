import { NextFunction, Request, Response } from "express";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";

function bodyParserStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { status?: number; type?: string };
  if (e.type === "entity.too.large" || e.status === 413) return 413;
  if (e.type === "entity.parse.failed") return 400;
  return undefined;
}

export default function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) {
    logger.error("Request failed after response started", { err });
    return next(err);
  }

  if (err instanceof HttpError) {
    if (err.statusCode >= 500) logger.error("Request failed", { status: err.statusCode, code: err.code, path: req.path });
    return res.status(err.statusCode).json({ message: err.message, ...(err.code ? { code: err.code } : {}) });
  }

  const parserStatus = bodyParserStatus(err);
  if (parserStatus === 413) return res.status(413).json({ message: "Request body too large" });
  if (parserStatus === 400) return res.status(400).json({ message: "Request body is not valid JSON" });

  logger.error("Request failed", { err, path: req.path });
  return res.status(500).json({ message: "Internal server error" });
}
